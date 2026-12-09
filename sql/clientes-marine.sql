-- Lista exclusiva do marketing. Não altera clientes, vendedores ou pedidos.
BEGIN;

CREATE TABLE IF NOT EXISTS public.clientes_marine_marketing_importacoes (
  id uuid PRIMARY KEY,
  arquivo text NOT NULL CHECK (length(arquivo) BETWEEN 1 AND 200),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  quantidade integer NOT NULL CHECK (quantidade BETWEEN 1 AND 30000),
  importado_em timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.clientes_marine_marketing (
  cnpj text PRIMARY KEY CHECK (cnpj ~ '^[0-9]{14}$'),
  nome text NOT NULL CHECK (length(trim(nome)) BETWEEN 1 AND 300),
  email text NOT NULL DEFAULT '' CHECK (length(email) <= 500),
  frequencia_meses numeric(12,4) CHECK (frequencia_meses >= 0),
  ticket_medio numeric(18,2) CHECK (ticket_medio > 0),
  ultima_compra date,
  ativo boolean NOT NULL DEFAULT true,
  importacao_id uuid NOT NULL REFERENCES public.clientes_marine_marketing_importacoes(id),
  importado_em timestamptz NOT NULL DEFAULT now()
);

-- Compatível com a primeira versão: permite clientes sem compras e acrescenta histórico.
ALTER TABLE public.clientes_marine_marketing
  ALTER COLUMN ticket_medio DROP NOT NULL,
  ALTER COLUMN ultima_compra DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS historico_disponivel boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS historico_inicio date,
  ADD COLUMN IF NOT EXISTS historico_fim date,
  ADD COLUMN IF NOT EXISTS historico_mensal jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(historico_mensal)='array'),
  ADD COLUMN IF NOT EXISTS pedidos_periodo integer CHECK (pedidos_periodo>=0),
  ADD COLUMN IF NOT EXISTS evolucao_status text NOT NULL DEFAULT 'sem_historico'
    CHECK (evolucao_status IN ('sem_historico','sem_base','crescimento','queda','estavel','retomada','sem_movimento')),
  ADD COLUMN IF NOT EXISTS evolucao_percentual numeric;

ALTER TABLE public.clientes_marine_marketing
  ADD COLUMN IF NOT EXISTS codigos_cliente jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(codigos_cliente)='array'),
  ADD COLUMN IF NOT EXISTS grupo_clientes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(grupo_clientes)='array'),
  ADD COLUMN IF NOT EXISTS cliente_individual jsonb CHECK(cliente_individual IS NULL OR jsonb_typeof(cliente_individual)='object');

ALTER TABLE public.clientes_marine_marketing
  ADD COLUMN IF NOT EXISTS classe_abc text NOT NULL DEFAULT 'SEM_BASE' CHECK(classe_abc IN ('A','B','C','SEM_COMPRAS','SEM_BASE')),
  ADD COLUMN IF NOT EXISTS faturamento_periodo numeric(18,2) CHECK(faturamento_periodo>=0),
  ADD COLUMN IF NOT EXISTS vendedores_responsaveis jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(vendedores_responsaveis)='array'),
  ADD COLUMN IF NOT EXISTS vendedores_texto text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS clientes_marine_marketing_abc_ativo ON public.clientes_marine_marketing(classe_abc,cnpj) WHERE ativo;

CREATE INDEX IF NOT EXISTS clientes_marine_marketing_nome_ativo
  ON public.clientes_marine_marketing(nome,cnpj) WHERE ativo;
ALTER TABLE public.clientes_marine_marketing ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clientes_marine_marketing_importacoes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.clientes_marine_marketing FROM anon, authenticated;
REVOKE ALL ON public.clientes_marine_marketing_importacoes FROM anon, authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.clientes_marine_marketing TO service_role;
GRANT SELECT,INSERT ON public.clientes_marine_marketing_importacoes TO service_role;

CREATE OR REPLACE FUNCTION public.tabela_importar_clientes_marketing(
  p_clientes jsonb, p_importacao uuid, p_arquivo text, p_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public
SET statement_timeout='55s'
AS $$
DECLARE
  quantidade integer;
  anterior public.clientes_marine_marketing_importacoes%ROWTYPE;
  momento timestamptz := statement_timestamp();
BEGIN
  IF jsonb_typeof(p_clientes) IS DISTINCT FROM 'array' OR p_importacao IS NULL THEN
    RAISE EXCEPTION 'Importação inválida.';
  END IF;
  quantidade := jsonb_array_length(p_clientes);
  IF quantidade NOT BETWEEN 1 AND 30000 THEN
    RAISE EXCEPTION 'A lista deve ter entre 1 e 30000 clientes.';
  END IF;
  IF NOT pg_try_advisory_xact_lock(81208122026::bigint) THEN
    RAISE EXCEPTION 'Outra importação de marketing está em andamento. Aguarde.';
  END IF;
  SELECT * INTO anterior FROM public.clientes_marine_marketing_importacoes WHERE id=p_importacao;
  IF FOUND THEN
    IF anterior.sha256 IS DISTINCT FROM p_sha256 OR anterior.quantidade<>quantidade THEN
      RAISE EXCEPTION 'A tentativa de importação corresponde a outro arquivo.';
    END IF;
    RETURN jsonb_build_object('importados',anterior.quantidade,'repetida',true,'importado_em',anterior.importado_em);
  END IF;
  IF (SELECT count(DISTINCT item->>'cnpj') FROM jsonb_array_elements(p_clientes) item)<>quantidade THEN
    RAISE EXCEPTION 'A lista contém CNPJ repetido ou ausente.';
  END IF;
  INSERT INTO public.clientes_marine_marketing_importacoes(id,arquivo,sha256,quantidade,importado_em)
  VALUES(p_importacao,p_arquivo,p_sha256,quantidade,momento);

  INSERT INTO public.clientes_marine_marketing(cnpj,nome,email,frequencia_meses,ticket_medio,ultima_compra,ativo,importacao_id,importado_em,
    historico_disponivel,historico_inicio,historico_fim,historico_mensal,pedidos_periodo,evolucao_status,evolucao_percentual,codigos_cliente,grupo_clientes,cliente_individual,classe_abc,faturamento_periodo,vendedores_responsaveis,vendedores_texto)
  SELECT cnpj,nome,coalesce(email,''),frequencia_meses,ticket_medio,ultima_compra,true,p_importacao,momento,
    coalesce(historico_disponivel,false),historico_inicio,historico_fim,coalesce(historico_mensal,'[]'::jsonb),pedidos_periodo,coalesce(evolucao_status,'sem_historico'),evolucao_percentual,coalesce(codigos_cliente,'[]'::jsonb),coalesce(grupo_clientes,'[]'::jsonb),cliente_individual,coalesce(classe_abc,'SEM_BASE'),faturamento_periodo,coalesce(vendedores_responsaveis,'[]'::jsonb),coalesce(vendedores_texto,'')
  FROM jsonb_to_recordset(p_clientes) AS c(cnpj text,nome text,email text,frequencia_meses numeric,ticket_medio numeric,ultima_compra date,
    historico_disponivel boolean,historico_inicio date,historico_fim date,historico_mensal jsonb,pedidos_periodo integer,evolucao_status text,evolucao_percentual numeric,codigos_cliente jsonb,grupo_clientes jsonb,cliente_individual jsonb,classe_abc text,faturamento_periodo numeric,vendedores_responsaveis jsonb,vendedores_texto text)
  WHERE true
  ON CONFLICT(cnpj) DO UPDATE SET nome=excluded.nome,email=excluded.email,
    frequencia_meses=excluded.frequencia_meses,ticket_medio=excluded.ticket_medio,
    ultima_compra=excluded.ultima_compra,ativo=true,importacao_id=excluded.importacao_id,importado_em=excluded.importado_em,
    historico_disponivel=excluded.historico_disponivel,historico_inicio=excluded.historico_inicio,historico_fim=excluded.historico_fim,
    historico_mensal=excluded.historico_mensal,pedidos_periodo=excluded.pedidos_periodo,evolucao_status=excluded.evolucao_status,evolucao_percentual=excluded.evolucao_percentual,
    codigos_cliente=excluded.codigos_cliente,grupo_clientes=excluded.grupo_clientes,cliente_individual=excluded.cliente_individual,classe_abc=excluded.classe_abc,faturamento_periodo=excluded.faturamento_periodo,vendedores_responsaveis=excluded.vendedores_responsaveis,vendedores_texto=excluded.vendedores_texto;

  -- Quem não veio na lista nova sai apenas desta tela. O cadastro principal é preservado.
  UPDATE public.clientes_marine_marketing SET ativo=false
  WHERE ativo AND importacao_id<>p_importacao;
  RETURN jsonb_build_object('importados',quantidade,'repetida',false,'importado_em',momento);
END;
$$;
REVOKE ALL ON FUNCTION public.tabela_importar_clientes_marketing(jsonb,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tabela_importar_clientes_marketing(jsonb,uuid,text,text) TO service_role;
-- Recebe lotes pequenos sem alterar a lista publicada.
CREATE TABLE IF NOT EXISTS public.clientes_marine_marketing_lotes (
  importacao_id uuid NOT NULL,
  numero integer NOT NULL CHECK(numero>=0),
  arquivo text NOT NULL CHECK(length(arquivo) BETWEEN 1 AND 200),
  sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
  quantidade integer NOT NULL CHECK(quantidade BETWEEN 1 AND 30000),
  clientes jsonb NOT NULL CHECK(jsonb_typeof(clientes)='array' AND jsonb_array_length(clientes) BETWEEN 1 AND 250),
  criado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(importacao_id,numero)
);
ALTER TABLE public.clientes_marine_marketing_lotes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.clientes_marine_marketing_lotes FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,DELETE ON public.clientes_marine_marketing_lotes TO service_role;

CREATE OR REPLACE FUNCTION public.tabela_preparar_clientes_marketing(
  p_clientes jsonb,p_importacao uuid,p_arquivo text,p_sha256 text,p_numero integer,p_quantidade integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public SET statement_timeout='15s'
AS $$
DECLARE anterior public.clientes_marine_marketing_importacoes%ROWTYPE; recebidos integer;
BEGIN
  IF p_importacao IS NULL OR p_quantidade IS NULL OR p_quantidade NOT BETWEEN 1 AND 30000
    OR p_numero IS NULL OR p_numero<0 OR p_numero*250>=p_quantidade
    OR jsonb_typeof(p_clientes) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Lote de importação inválido.';
  END IF;
  IF jsonb_array_length(p_clientes)<>least(250,p_quantidade-p_numero*250) THEN
    RAISE EXCEPTION 'Quantidade do lote inválida.';
  END IF;
  IF NOT pg_try_advisory_xact_lock(81208122026::bigint) THEN
    RAISE EXCEPTION 'Outra importação de marketing está em andamento. Aguarde.';
  END IF;
  SELECT * INTO anterior FROM public.clientes_marine_marketing_importacoes WHERE id=p_importacao;
  IF FOUND THEN
    IF anterior.sha256 IS DISTINCT FROM p_sha256 OR anterior.quantidade<>p_quantidade THEN
      RAISE EXCEPTION 'A tentativa de importação corresponde a outro arquivo.';
    END IF;
    RETURN jsonb_build_object('finalizada',true,'importados',anterior.quantidade,'repetida',true,'importado_em',anterior.importado_em);
  END IF;
  IF EXISTS(SELECT 1 FROM public.clientes_marine_marketing_lotes WHERE importacao_id=p_importacao
    AND (arquivo IS DISTINCT FROM p_arquivo OR sha256 IS DISTINCT FROM p_sha256 OR quantidade<>p_quantidade
      OR (numero=p_numero AND clientes IS DISTINCT FROM p_clientes))) THEN
    RAISE EXCEPTION 'A tentativa de importação corresponde a outro arquivo.';
  END IF;
  IF p_numero=0 THEN
    DELETE FROM public.clientes_marine_marketing_lotes WHERE criado_em<now()-interval '2 days' AND importacao_id<>p_importacao;
  END IF;
  INSERT INTO public.clientes_marine_marketing_lotes(importacao_id,numero,arquivo,sha256,quantidade,clientes)
    VALUES(p_importacao,p_numero,p_arquivo,p_sha256,p_quantidade,p_clientes) ON CONFLICT DO NOTHING;
  SELECT sum(jsonb_array_length(clientes)) INTO recebidos FROM public.clientes_marine_marketing_lotes WHERE importacao_id=p_importacao;
  RETURN jsonb_build_object('recebidos',recebidos,'total',p_quantidade,'finalizada',false);
END;
$$;

CREATE OR REPLACE FUNCTION public.tabela_concluir_clientes_marketing(p_importacao uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public SET statement_timeout='55s'
AS $$
DECLARE anterior public.clientes_marine_marketing_importacoes%ROWTYPE;
  lote public.clientes_marine_marketing_lotes%ROWTYPE; lista jsonb; resultado jsonb; recebidos integer; lotes integer;
BEGIN
  IF NOT pg_try_advisory_xact_lock(81208122026::bigint) THEN
    RAISE EXCEPTION 'Outra importação de marketing está em andamento. Aguarde.';
  END IF;
  SELECT * INTO anterior FROM public.clientes_marine_marketing_importacoes WHERE id=p_importacao;
  IF FOUND THEN
    RETURN jsonb_build_object('importados',anterior.quantidade,'repetida',true,'importado_em',anterior.importado_em);
  END IF;
  SELECT * INTO lote FROM public.clientes_marine_marketing_lotes WHERE importacao_id=p_importacao AND numero=0;
  IF NOT FOUND THEN RAISE EXCEPTION 'Importação incompleta.'; END IF;
  SELECT sum(jsonb_array_length(clientes)),count(*) INTO recebidos,lotes
    FROM public.clientes_marine_marketing_lotes WHERE importacao_id=p_importacao;
  IF recebidos<>lote.quantidade OR lotes<>(lote.quantidade+249)/250 THEN RAISE EXCEPTION 'Importação incompleta.'; END IF;
  SELECT jsonb_agg(e.item ORDER BY l.numero,e.pos) INTO lista
    FROM public.clientes_marine_marketing_lotes l
    CROSS JOIN LATERAL jsonb_array_elements(l.clientes) WITH ORDINALITY AS e(item,pos)
    WHERE l.importacao_id=p_importacao;
  -- Publicação e limpeza são uma única transação: falhas preservam a lista anterior.
  resultado:=public.tabela_importar_clientes_marketing(lista,p_importacao,lote.arquivo,lote.sha256);
  DELETE FROM public.clientes_marine_marketing_lotes WHERE importacao_id=p_importacao;
  RETURN resultado;
END;
$$;
REVOKE ALL ON FUNCTION public.tabela_preparar_clientes_marketing(jsonb,uuid,text,text,integer,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.tabela_concluir_clientes_marketing(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tabela_preparar_clientes_marketing(jsonb,uuid,text,text,integer,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.tabela_concluir_clientes_marketing(uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
