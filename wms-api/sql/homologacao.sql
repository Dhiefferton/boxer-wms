-- ============================================================
-- Homologação (Sankhya) no MESMO banco — schema "homolog" + usuário que só enxerga ele
-- ============================================================
-- Rode no SQL Editor do Supabase (uma vez em cada banco: Operações e WMS). Não altera nenhum dado
-- da produção (public): só cria o schema homolog, as funções de cópia e o usuário homolog_app.
--
-- 15/12/2026: a cópia é feita TABELA POR TABELA (cada chamada é uma transação pequena). A cópia inteira
-- de uma vez derrubou o banco do Operações (servidor Nano, disco a 90%). Nunca copiar tudo numa chamada só.
--
-- Para usar:
--   1) Senha do usuário (invente, só letras e números):  ALTER ROLE homolog_app PASSWORD '...';
--   2) SELECT homolog_admin.preparar();                     -- zera o schema homolog e copia as sequências
--   3) SELECT * FROM homolog_admin.plano();                  -- lista as tabelas, tamanho e se copia dados
--   4) SELECT homolog_admin.copiar_tabela(tabela, com_dados) FROM homolog_admin.plano()
--        WHERE tabela IN (...);                             -- poucas por vez (até ~20 MB por chamada)
--   5) SELECT homolog_admin.conferir();                      -- confere se faltou alguma tabela
--   6) Vercel: DATABASE_URL_HOMOLOG (pooler de transação, usuário homolog_app.<projeto>) + HOMOLOGACAO_LIGADA=1.
--
-- Desfazer tudo: DROP SCHEMA homolog CASCADE; DROP SCHEMA homolog_admin CASCADE; DROP ROLE homolog_app;
-- ============================================================

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'homolog_app') THEN
    CREATE ROLE homolog_app LOGIN;
  END IF;
END $$;
-- Procura primeiro no homolog; tabela da produção ele não tem permissão nem de ler
ALTER ROLE homolog_app SET search_path = homolog, public, extensions;
ALTER ROLE homolog_app SET statement_timeout = '60s';
-- quem roda este script passa as tabelas do homolog para o homolog_app (dono delas: o sistema cria/altera colunas lá)
GRANT homolog_app TO CURRENT_USER;

CREATE SCHEMA IF NOT EXISTS homolog_admin;
REVOKE ALL ON SCHEMA homolog_admin FROM PUBLIC;
DROP FUNCTION IF EXISTS homolog_admin.recriar();

-- Tabelas que entram só com a estrutura (cache/log grandes, sem uso nos testes do ERP)
CREATE TABLE IF NOT EXISTS homolog_admin.sem_dados (tabela text PRIMARY KEY);
INSERT INTO homolog_admin.sem_dados VALUES
  ('rel_cards'), ('bx_pipefy_copia_registros'), ('bx_pipefy_copia_cards'), ('pipefy_chamadas'), ('logs')
ON CONFLICT DO NOTHING;
-- WMS: backups antigos (bkp_*) também só com a estrutura
INSERT INTO homolog_admin.sem_dados SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'bkp\_%' ON CONFLICT DO NOTHING;

-- 1) Zera o schema homolog e copia as sequências (com o valor atual da produção)
CREATE OR REPLACE FUNCTION homolog_admin.preparar() RETURNS text
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $fn$
DECLARE s record; n int := 0;
BEGIN
  EXECUTE 'DROP SCHEMA IF EXISTS homolog CASCADE';
  EXECUTE 'CREATE SCHEMA homolog';
  -- o novo dono das tabelas precisa de CREATE no schema
  EXECUTE 'GRANT USAGE, CREATE ON SCHEMA homolog TO homolog_app';
  FOR s IN SELECT sequencename, COALESCE(last_value, start_value) AS v, last_value IS NOT NULL AS chamado
             FROM pg_sequences WHERE schemaname = 'public' LOOP
    EXECUTE format('CREATE SEQUENCE homolog.%I', s.sequencename);
    PERFORM setval(('homolog.' || quote_ident(s.sequencename))::regclass, s.v, s.chamado);
    EXECUTE format('ALTER SEQUENCE homolog.%I OWNER TO homolog_app', s.sequencename);
    n := n + 1;
  END LOOP;
  EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA homolog GRANT ALL ON TABLES TO homolog_app';
  EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA homolog GRANT ALL ON SEQUENCES TO homolog_app';
  RETURN format('Schema homolog zerado; %s sequências copiadas. Agora copie as tabelas (homolog_admin.plano()).', n);
END $fn$;

-- 2) Plano: tabelas do public, tamanho estimado SEM arquivos (bytea/base64 ficam vazios) e se copia dados
CREATE OR REPLACE FUNCTION homolog_admin.plano()
RETURNS TABLE (tabela text, mb numeric, com_dados boolean, copiada boolean)
LANGUAGE sql STABLE SET search_path = public, pg_catalog AS $fn$
  SELECT t.tablename::text,
         round(CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = t.tablename
                                    AND (c.data_type = 'bytea' OR c.column_name LIKE '%base64%'))
                    THEN 1 ELSE pg_total_relation_size(format('public.%I', t.tablename)::regclass) / 1048576.0 END, 1),
         NOT EXISTS (SELECT 1 FROM homolog_admin.sem_dados s WHERE s.tabela = t.tablename),
         to_regclass(format('homolog.%I', t.tablename)) IS NOT NULL
    FROM pg_tables t WHERE t.schemaname = 'public'
   ORDER BY 2 DESC, 1;
$fn$;

-- 3) Copia UMA tabela (estrutura, dados sem arquivos, numeração, gatilhos, dono, permissões)
CREATE OR REPLACE FUNCTION homolog_admin.copiar_tabela(p_tabela text, p_com_dados boolean DEFAULT true) RETURNS text
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $fn$
DECLARE c record; tr record; cols text; vals text; linhas bigint := 0;
BEGIN
  IF to_regclass(format('public.%I', p_tabela)) IS NULL THEN RAISE EXCEPTION 'tabela public.% não existe', p_tabela; END IF;
  IF to_regnamespace('homolog') IS NULL THEN RAISE EXCEPTION 'rode homolog_admin.preparar() antes'; END IF;
  EXECUTE format('DROP TABLE IF EXISTS homolog.%I CASCADE', p_tabela);
  EXECUTE format('CREATE TABLE homolog.%I (LIKE public.%I INCLUDING ALL)', p_tabela, p_tabela);
  -- padrão nextval('x') passa a usar a sequência do homolog
  FOR c IN SELECT column_name, column_default, substring(column_default from 'nextval\(''(?:public\.)?([^'']+)''') AS seq
             FROM information_schema.columns
             WHERE table_schema = 'homolog' AND table_name = p_tabela AND column_default LIKE '%nextval(%' LOOP
    -- sequência criada depois do preparar(): cria agora, com o valor da produção
    IF c.seq IS NOT NULL AND to_regclass('homolog.' || quote_ident(c.seq)) IS NULL AND to_regclass('public.' || quote_ident(c.seq)) IS NOT NULL THEN
      EXECUTE format('CREATE SEQUENCE homolog.%I', c.seq);
      PERFORM setval(('homolog.' || quote_ident(c.seq))::regclass, COALESCE(sq.last_value, sq.start_value), sq.last_value IS NOT NULL)
         FROM pg_sequences sq WHERE sq.schemaname = 'public' AND sq.sequencename = c.seq;
      EXECUTE format('ALTER SEQUENCE homolog.%I OWNER TO homolog_app', c.seq);
    END IF;
    EXECUTE format('ALTER TABLE homolog.%I ALTER COLUMN %I SET DEFAULT %s', p_tabela, c.column_name,
      regexp_replace(c.column_default, 'nextval\(''(public\.)?([^'']+)''', 'nextval(''homolog.\2''', 'g'));
  END LOOP;
  IF p_com_dados THEN
    -- colunas de arquivo (bytea e *_base64, de qualquer tipo = fotos, vídeos, PDFs) ficam vazias
    SELECT string_agg(format('%I', column_name), ', ' ORDER BY ordinal_position),
           string_agg(CASE WHEN data_type = 'bytea' OR column_name LIKE '%base64%' THEN
                             CASE WHEN is_nullable = 'YES' THEN 'NULL'
                                  WHEN data_type = 'bytea' THEN '''''::bytea'
                                  WHEN data_type = 'ARRAY' THEN '''{}'''
                                  WHEN data_type IN ('json', 'jsonb') THEN '''[]'''
                                  ELSE '''''' END
                           ELSE format('%I', column_name) END, ', ' ORDER BY ordinal_position)
      INTO cols, vals
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = p_tabela AND is_generated = 'NEVER';
    IF cols IS NOT NULL THEN
      EXECUTE format('INSERT INTO homolog.%I (%s) OVERRIDING SYSTEM VALUE SELECT %s FROM public.%I', p_tabela, cols, vals, p_tabela);
      GET DIAGNOSTICS linhas = ROW_COUNT;
    END IF;
  END IF;
  -- colunas "identity" continuam a numeração de onde a produção parou
  FOR c IN SELECT column_name FROM information_schema.columns
             WHERE table_schema = 'homolog' AND table_name = p_tabela AND is_identity = 'YES' LOOP
    EXECUTE format('SELECT setval(pg_get_serial_sequence(%L, %L), GREATEST(COALESCE((SELECT max(%I) FROM public.%I), 0), 1), true)',
      'homolog.' || quote_ident(p_tabela), c.column_name, c.column_name, p_tabela);
  END LOOP;
  -- gatilhos da tabela
  FOR tr IN SELECT pg_get_triggerdef(g.oid) AS def FROM pg_trigger g
             WHERE g.tgrelid = format('public.%I', p_tabela)::regclass AND NOT g.tgisinternal LOOP
    BEGIN
      EXECUTE replace(tr.def, ' ON public.', ' ON homolog.');
    EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'gatilho não copiado: %', tr.def;
    END;
  END LOOP;
  EXECUTE format('ALTER TABLE homolog.%I OWNER TO homolog_app', p_tabela);
  EXECUTE format('GRANT ALL ON homolog.%I TO homolog_app', p_tabela);
  RETURN format('%s: %s linha(s)%s', p_tabela, linhas, CASE WHEN p_com_dados THEN '' ELSE ' (só estrutura)' END);
END $fn$;

-- 4) Conferência: o que ainda falta copiar
CREATE OR REPLACE FUNCTION homolog_admin.conferir() RETURNS text
LANGUAGE sql STABLE SET search_path = public, pg_catalog AS $fn$
  SELECT CASE WHEN count(*) FILTER (WHERE NOT copiada) = 0
              THEN format('Homologação completa: %s tabelas.', count(*))
              ELSE format('Faltam %s de %s tabelas: %s', count(*) FILTER (WHERE NOT copiada), count(*),
                          string_agg(tabela, ', ') FILTER (WHERE NOT copiada)) END
    FROM homolog_admin.plano();
$fn$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA homolog_admin FROM PUBLIC;
