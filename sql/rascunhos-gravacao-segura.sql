-- Aplicar no SQL Editor ANTES de publicar server_novo.js e index.html.
-- Não executa exclusão nem regrava pedidos existentes. Acrescenta controle de versão.
BEGIN;
ALTER TABLE public.pedidos02 ADD COLUMN IF NOT EXISTS revisao_rascunho bigint NOT NULL DEFAULT 0;
ALTER TABLE public.pedidos02 ADD COLUMN IF NOT EXISTS ultima_gravacao_cliente text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pedidos02_gravacao_cliente
 ON public.pedidos02(cnpj_cliente,ultima_gravacao_cliente) WHERE ultima_gravacao_cliente IS NOT NULL;

CREATE OR REPLACE FUNCTION public.tabela_gravar_rascunho_seguro(p_dados jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
 v_cnpj text:=p_dados->>'cnpj_cliente';
 v_id public.pedidos02.id%TYPE:=(p_dados->>'id')::integer;
 v_status text:=coalesce(p_dados->>'status','RASCUNHO');
 v_acao text:=coalesce(p_dados->>'acao','salvar');
 v_token text:=p_dados->>'gravacao_cliente';
 v_revisao bigint:=(p_dados->>'revisao_rascunho')::bigint;
 v_representante public.pedidos02.codigo_representante%TYPE:=p_dados->>'codigo_representante';
 v_pedido public.pedidos02%ROWTYPE;
 v_outro public.pedidos02%ROWTYPE;
 v_itens jsonb:=p_dados->'itens';
 v_total numeric;
BEGIN
 IF v_cnpj IS NULL OR v_cnpj !~ '^[0-9]{14}$' OR v_acao NOT IN ('salvar','excluir') THEN
  RAISE EXCEPTION 'Cliente ou operação inválida.';
 END IF;
 -- A trava é do banco: protege também processos diferentes do servidor.
 PERFORM pg_advisory_xact_lock(hashtextextended('tabela-rascunho:'||v_cnpj,0));
 IF v_acao='salvar' AND v_token IS NOT NULL THEN
  SELECT * INTO v_outro FROM public.pedidos02 WHERE cnpj_cliente::text=v_cnpj AND ultima_gravacao_cliente=v_token FOR UPDATE;
  IF FOUND THEN RETURN jsonb_build_object('ok',true,'id',v_outro.id,'revisao_rascunho',v_outro.revisao_rascunho); END IF;
 END IF;
 IF v_id IS NOT NULL THEN
  SELECT * INTO v_pedido FROM public.pedidos02 WHERE id=v_id FOR UPDATE;
  IF FOUND AND v_pedido.cnpj_cliente::text IS DISTINCT FROM v_cnpj THEN
   RETURN jsonb_build_object('ok',false,'codigo','CLIENTE_DIVERGENTE','erro','O pedido não corresponde ao cliente conectado.');
  END IF;
 END IF;
 IF v_pedido.id IS NULL THEN
  IF v_id IS NOT NULL AND (v_acao='excluir' OR coalesce((p_dados->>'recuperar_removido')::boolean,false)=false) THEN
   RETURN jsonb_build_object('ok',false,'codigo','RASCUNHO_REMOVIDO','erro','O rascunho foi excluído. Seu carrinho local foi preservado.');
  END IF;
  SELECT * INTO v_outro FROM public.pedidos02 WHERE cnpj_cliente::text=v_cnpj AND status='RASCUNHO' ORDER BY id DESC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
   IF v_acao='salvar' AND v_token IS NOT NULL AND v_outro.ultima_gravacao_cliente=v_token THEN
    RETURN jsonb_build_object('ok',true,'id',v_outro.id,'revisao_rascunho',v_outro.revisao_rascunho);
   END IF;
   RETURN jsonb_build_object('ok',false,'codigo','RASCUNHO_CONFLITO','rascunho_id',v_outro.id,'erro','Já existe um rascunho salvo. Abra Meus Pedidos; nenhum item foi substituído.');
  END IF;
 ELSE
  IF v_acao='salvar' AND v_token IS NOT NULL AND v_pedido.ultima_gravacao_cliente=v_token THEN
   RETURN jsonb_build_object('ok',true,'id',v_pedido.id,'revisao_rascunho',v_pedido.revisao_rascunho);
  END IF;
  IF v_pedido.status IS DISTINCT FROM 'RASCUNHO' THEN
   RETURN jsonb_build_object('ok',false,'codigo','PEDIDO_ENVIADO','erro','Este pedido já foi enviado. Nenhum item foi alterado.');
  END IF;
  IF coalesce((p_dados->>'legado')::boolean,false)=false AND (v_revisao IS NULL OR v_revisao<>v_pedido.revisao_rascunho) THEN
   RETURN jsonb_build_object('ok',false,'codigo','RASCUNHO_DESATUALIZADO','erro','O rascunho foi atualizado em outra aba. Seus itens locais foram preservados; confira Meus Pedidos antes de continuar.');
  END IF;
 END IF;
 IF v_acao='excluir' THEN
  IF p_dados->>'confirmacao_dupla' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Confirme duas vezes a exclusão do rascunho.'; END IF;
  DELETE FROM public.pedidos02_itens WHERE pedido_id=v_pedido.id;
  DELETE FROM public.pedidos02 WHERE id=v_pedido.id AND status='RASCUNHO' AND cnpj_cliente::text=v_cnpj;
  RETURN jsonb_build_object('ok',true,'id',v_pedido.id);
 END IF;
 IF v_status NOT IN ('RASCUNHO','ENVIADO') OR v_token IS NULL OR length(v_token) NOT BETWEEN 10 AND 150
    OR jsonb_typeof(v_itens) IS DISTINCT FROM 'array' OR jsonb_array_length(v_itens)>2000 THEN
  RAISE EXCEPTION 'Dados de gravação inválidos.';
 END IF;
 IF jsonb_array_length(v_itens)=0 AND (v_pedido.id IS NULL OR v_status<>'RASCUNHO') THEN RAISE EXCEPTION 'Carrinho vazio.'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_itens) i WHERE
    coalesce(btrim(i->>'codigo'),'')='' OR length(i->>'codigo')>100 OR
    coalesce((i->>'qtd')::numeric,0)<=0 OR (i->>'qtd')::numeric<>trunc((i->>'qtd')::numeric) OR
    coalesce((i->>'precoBase')::numeric,-1)<0 OR coalesce((i->>'precoFinal')::numeric,-1)<0) OR
    (SELECT count(*)<>count(DISTINCT i->>'codigo') FROM jsonb_array_elements(v_itens) i) THEN
  RAISE EXCEPTION 'Itens inválidos ou códigos repetidos.';
 END IF;
 SELECT coalesce(sum(round((i->>'qtd')::numeric*(i->>'precoFinal')::numeric,2)),0) INTO v_total FROM jsonb_array_elements(v_itens) i;
 IF v_pedido.id IS NULL THEN
  INSERT INTO public.pedidos02(cnpj_cliente,codigo_representante,status,total,data_criacao)
  VALUES(v_cnpj,v_representante,'RASCUNHO',0,timezone('UTC',now())) RETURNING * INTO v_pedido;
 END IF;
 -- DELETE e INSERT são parte da mesma transação. Qualquer erro desfaz ambos.
 DELETE FROM public.pedidos02_itens WHERE pedido_id=v_pedido.id;
 INSERT INTO public.pedidos02_itens(pedido_id,codigo_produto,descricao,quantidade,preco_base,preco_final,esgotado)
 SELECT v_pedido.id,i->>'codigo',i->>'desc',(i->>'qtd')::integer,(i->>'precoBase')::numeric,(i->>'precoFinal')::numeric,coalesce((i->>'esgotado')::boolean,false)
 FROM jsonb_array_elements(v_itens) i;
 SELECT coalesce(sum(round(coalesce(preco_final,0)::numeric*quantidade::numeric,2)),0) INTO v_total
 FROM public.pedidos02_itens WHERE pedido_id=v_pedido.id;
 UPDATE public.pedidos02 SET status=v_status,total=v_total,data_criacao=timezone('UTC',now()),
  composicao_agrupados=p_dados->'composicao_agrupados',
  revisao_rascunho=revisao_rascunho+1,ultima_gravacao_cliente=v_token
 WHERE id=v_pedido.id RETURNING * INTO v_pedido;
 RETURN jsonb_build_object('ok',true,'id',v_pedido.id,'revisao_rascunho',v_pedido.revisao_rascunho);
END; $$;
REVOKE ALL ON FUNCTION public.tabela_gravar_rascunho_seguro(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tabela_gravar_rascunho_seguro(jsonb) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
