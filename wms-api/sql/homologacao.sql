-- ============================================================
-- Homologação (Sankhya) no MESMO banco — schema "homolog" + usuário que só enxerga ele
-- ============================================================
-- Rode no SQL Editor do Supabase (uma vez em cada banco: Operações e WMS). Não altera nenhum dado
-- da produção (public): só cria o schema homolog, a função de cópia e o usuário homolog_app.
--
-- Depois, para usar:
--   1) Defina a senha do usuário (invente uma, só letras e números, e guarde):
--        ALTER ROLE homolog_app PASSWORD 'SUA_SENHA_AQUI';
--   2) Faça a cópia (sem fotos/vídeos/arquivos: as colunas de arquivo ficam vazias):
--        SELECT homolog_admin.recriar();
--      (pode rodar de novo quando quiser começar os testes do zero)
--   3) Na Vercel do sistema: DATABASE_URL_HOMOLOG = a mesma URL do pooler de transação, trocando o
--      usuário "postgres.<projeto>" por "homolog_app.<projeto>" e a senha pela do passo 1;
--      HOMOLOGACAO_LIGADA = 1. Redeploy. (Para desligar: HOMOLOGACAO_LIGADA = 0.)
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
-- quem roda este script precisa poder passar as tabelas do homolog para o homolog_app (dono delas,
-- para o sistema conseguir criar/alterar colunas lá quando vier coluna nova)
GRANT homolog_app TO CURRENT_USER;

-- Função fora do schema public (não fica exposta pela API do Supabase)
CREATE SCHEMA IF NOT EXISTS homolog_admin;
REVOKE ALL ON SCHEMA homolog_admin FROM PUBLIC;

CREATE OR REPLACE FUNCTION homolog_admin.recriar() RETURNS text
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $fn$
DECLARE
  t record; c record; s record; tr record;
  cols text; vals text; n_tab int := 0; n_seq int := 0;
BEGIN
  SET LOCAL statement_timeout = 0;
  EXECUTE 'DROP SCHEMA IF EXISTS homolog CASCADE';
  EXECUTE 'CREATE SCHEMA homolog';

  -- 1) Sequências (com o valor atual da produção)
  FOR s IN SELECT sequencename, COALESCE(last_value, start_value) AS v, last_value IS NOT NULL AS chamado
             FROM pg_sequences WHERE schemaname = 'public' LOOP
    EXECUTE format('CREATE SEQUENCE homolog.%I', s.sequencename);
    PERFORM setval(('homolog.' || quote_ident(s.sequencename))::regclass, s.v, s.chamado);
    n_seq := n_seq + 1;
  END LOOP;

  -- 2) Tabelas: estrutura igual (índices, padrões, checks) + dados
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename LOOP
    EXECUTE format('CREATE TABLE homolog.%I (LIKE public.%I INCLUDING ALL)', t.tablename, t.tablename);
    -- padrão nextval('x') passa a usar a sequência do homolog
    FOR c IN SELECT column_name, column_default FROM information_schema.columns
               WHERE table_schema = 'homolog' AND table_name = t.tablename AND column_default LIKE '%nextval(%' LOOP
      EXECUTE format('ALTER TABLE homolog.%I ALTER COLUMN %I SET DEFAULT %s', t.tablename, c.column_name,
        regexp_replace(c.column_default, 'nextval\(''(public\.)?([^'']+)''', 'nextval(''homolog.\2''', 'g'));
    END LOOP;
    -- dados: colunas de arquivo (bytea e *_base64 = fotos, vídeos, PDFs) ficam vazias
    SELECT string_agg(format('%I', column_name), ', ' ORDER BY ordinal_position),
           string_agg(CASE WHEN data_type = 'bytea' THEN '''''::bytea'
                             WHEN data_type = 'text' AND column_name LIKE '%base64%' THEN ''''''
                             ELSE format('%I', column_name) END, ', ' ORDER BY ordinal_position)
      INTO cols, vals
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = t.tablename AND is_generated = 'NEVER';
    IF cols IS NOT NULL THEN
      EXECUTE format('INSERT INTO homolog.%I (%s) OVERRIDING SYSTEM VALUE SELECT %s FROM public.%I', t.tablename, cols, vals, t.tablename);
    END IF;
    -- colunas "identity" continuam a numeração de onde a produção parou
    FOR c IN SELECT column_name FROM information_schema.columns
               WHERE table_schema = 'homolog' AND table_name = t.tablename AND is_identity = 'YES' LOOP
      EXECUTE format('SELECT setval(pg_get_serial_sequence(%L, %L), GREATEST(COALESCE((SELECT max(%I) FROM homolog.%I), 0), 1), (SELECT count(*) > 0 FROM homolog.%I))',
        'homolog.' || quote_ident(t.tablename), c.column_name, c.column_name, t.tablename, t.tablename);
    END LOOP;
    n_tab := n_tab + 1;
  END LOOP;

  -- 3) Gatilhos (triggers) das tabelas
  FOR tr IN SELECT pg_get_triggerdef(g.oid) AS def FROM pg_trigger g
              JOIN pg_class k ON k.oid = g.tgrelid JOIN pg_namespace nsp ON nsp.oid = k.relnamespace
             WHERE nsp.nspname = 'public' AND NOT g.tgisinternal LOOP
    BEGIN
      EXECUTE replace(tr.def, ' ON public.', ' ON homolog.');
    EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'gatilho não copiado: %', tr.def;
    END;
  END LOOP;

  -- 4) Dono: o homolog_app (assim ele também consegue criar/alterar colunas no homolog)
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'homolog' LOOP
    EXECUTE format('ALTER TABLE homolog.%I OWNER TO homolog_app', t.tablename);
  END LOOP;
  FOR s IN SELECT cl.relname AS sequencename FROM pg_class cl JOIN pg_namespace nsp ON nsp.oid = cl.relnamespace
            WHERE nsp.nspname = 'homolog' AND cl.relkind = 'S' AND pg_get_userbyid(cl.relowner) <> 'homolog_app' LOOP
    BEGIN
      EXECUTE format('ALTER SEQUENCE homolog.%I OWNER TO homolog_app', s.sequencename);
    EXCEPTION WHEN OTHERS THEN NULL;  -- sequência presa a uma tabela já mudou junto com ela
    END;
  END LOOP;

  -- 5) Permissões: o usuário da homologação mexe só aqui
  EXECUTE 'GRANT USAGE, CREATE ON SCHEMA homolog TO homolog_app';
  EXECUTE 'GRANT ALL ON ALL TABLES IN SCHEMA homolog TO homolog_app';
  EXECUTE 'GRANT ALL ON ALL SEQUENCES IN SCHEMA homolog TO homolog_app';
  EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA homolog GRANT ALL ON TABLES TO homolog_app';
  EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA homolog GRANT ALL ON SEQUENCES TO homolog_app';

  RETURN format('Homologação recriada: %s tabelas e %s sequências copiadas (sem arquivos).', n_tab, n_seq);
END
$fn$;
REVOKE ALL ON FUNCTION homolog_admin.recriar() FROM PUBLIC;
