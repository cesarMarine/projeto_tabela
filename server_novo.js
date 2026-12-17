import { createHash as monitorPedidosHash, randomUUID as monitorPedidosUUID, randomBytes as marketingRandomBytes, timingSafeEqual as marketingTimingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { identificarDispositivo } from './acessos-dispositivo.js';
import { detectarDestaques, codigoNovidades } from './novidades-regras.js';
import { registrarAgrupados, composicaoPedido } from './agrupados-server.js';
import { registrarSecoesFamilias } from './familias-secoes-server.js';
import { registrarMetricasVendedor, lerCarteiraComAcessos } from './vendedor-metricas-server.js';
import { criarFilaPedidos } from './pedidos-concorrencia.js';
import { prepararClientes, importarClientesProtegidos } from './clientes-importacao.js';
import { criarCacheConsultas, registrarInvalidacaoConsultas } from './cache-consultas.js';
import { registrarLeituraPedidosVendedor } from './vendedor-pedidos-server.js';
const executarPedidoCliente = criarFilaPedidos();
import express from 'express';
import multer from 'multer';
import XLSX from 'xlsx';
import { createClient } from '@supabase/supabase-js';

const app = express();
const PORT = process.env.PORT || 3001;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const cacheConsultas = criarCacheConsultas();

// Múltiplos individuais: o HTML continua sendo a regra padrão dos produtos antigos.
const codigoMultiploVenda = v => String(v??'').trim().replace(/^0+(?=\d)/,'').toLowerCase();
const htmlMultiplosVenda = readFileSync(new URL('./index.html',import.meta.url),'utf8');
const multiplosLegadosVenda = new Map();
for(const [nome,multiplo]of [['PRODUTOS_LOTE_10',10],['PRODUTOS_LOTE_12',12]]){
  const trecho=htmlMultiplosVenda.match(new RegExp('const '+nome+' = \\[([\\s\\S]*?)\\];'));
  if(!trecho)throw new Error('Lista de múltiplos não encontrada no index.html: '+nome);
  for(const m of trecho[1].matchAll(/['"]([^'"]+)['"]/g))if(!multiplosLegadosVenda.has(codigoMultiploVenda(m[1])))multiplosLegadosVenda.set(codigoMultiploVenda(m[1]),multiplo);
}
async function carregarMultiplosVenda(){
  return cacheConsultas.obter('multiplos:venda',300000,async()=>{
    const regras=new Map();
    for(let inicio=0;;inicio+=1000){
      const {data,error}=await supabase.from('produtos_multiplos_venda').select('codigo,multiplo').order('codigo').range(inicio,inicio+999);
      if(error){if(['42P01','PGRST205'].includes(error.code))return {disponivel:false,regras};throw error;}
      for(const p of data||[])regras.set(codigoMultiploVenda(p.codigo),p.multiplo);
      if(!data||data.length<1000)break;
    }
    return {disponivel:true,regras};
  });
}
async function validarMultiplosVenda(body){
  if(!Array.isArray(body?.itens)||!body.itens.length)return;
  const {regras}=await carregarMultiplosVenda();
  let itens=body.itens;
  if(body.composicao_agrupados){
    composicaoPedido(body);
    itens=Object.entries(body.composicao_agrupados.carrinho).filter(([c])=>!c.startsWith('kit:')).map(([codigo,i])=>({codigo,qtd:i.qtd}));
  }
  for(const item of itens){
    const codigo=codigoMultiploVenda(item.codigo),multiplo=regras.get(codigo)??multiplosLegadosVenda.get(codigo)??1;
    if(multiplo>1&&(!Number.isSafeInteger(Number(item.qtd))||Number(item.qtd)<=0||Number(item.qtd)%multiplo!==0))throw Object.assign(new Error('Produto '+item.codigo+': informe uma quantidade múltipla de '+multiplo+' ('+multiplo+', '+multiplo*2+', '+multiplo*3+'...).'),{status:400});
  }
}

// Compatibilidade cadastrada por produto, preservada nas importações do catálogo.
async function carregarCompatibilidades(){
  const resultado=await cacheConsultas.obter('compatibilidade:produtos',300000,async()=>{
    const textos=new Map();
    for(let inicio=0;;inicio+=1000){
      const {data,error}=await supabase.from('produtos_compatibilidade').select('codigo,compatibilidade').order('codigo').range(inicio,inicio+999);
      if(error){if(['42P01','PGRST205'].includes(error.code))return {disponivel:false,textos};throw error;}
      for(const p of data||[])textos.set(codigoMultiploVenda(p.codigo),p.compatibilidade);
      if(!data||data.length<1000)break;
    }
    return {disponivel:true,textos};
  });
  if(!resultado.disponivel)cacheConsultas.invalidarPrefixo('compatibilidade:');
  return resultado;
}

// Preços dos rascunhos são calculados no banco; o navegador não define o valor gravado.
async function controlePrecosRascunhos(){
  return cacheConsultas.obter('precos:controle',5000,async()=>{
    const {data,error}=await supabase.from('tabela_controle_precos').select('revisao,importando,atualizado_em').eq('id',1).maybeSingle();
    if(error){if(['42P01','PGRST205'].includes(error.code))return {ativo:false};throw error;}
    return {ativo:Boolean(data),...data};
  });
}
function erroRotinaPrecos(e){
  return ['PGRST202','42883','PGRST205','42P01'].includes(e?.code)?'Execute rascunhos-precos.sql no SQL Editor para habilitar a atualização dos rascunhos.':e?.message||'Não foi possível concluir a atualização dos preços.';
}
async function cotarItensPedido(cnpj,itens){
  const {data,error}=await supabase.rpc('tabela_cotar_itens',{p_cnpj:String(cnpj||''),p_itens:itens.map(i=>({codigo:String(i.codigo),qtd:Number(i.qtd)}))});
  if(error)throw error;return data;
}
async function prepararPrecosRascunho(req){
  if(!Array.isArray(req.body?.itens)||!req.body.itens.length)return;
  const controle=await controlePrecosRascunhos();if(!controle.ativo)return;
  if(controle.importando)throw Object.assign(new Error('A tabela está em atualização. Aguarde para salvar.'),{status:503});
  const precos=await cotarItensPedido(req.body.cnpj_cliente,req.body.itens),mapa=new Map(precos.itens.map(i=>[codigoMultiploVenda(i.codigo),i]));
  // Recalcular também no envio, inclusive para navegadores com a tabela antiga aberta.
  req.body.itens=req.body.itens.map(i=>({...i,...mapa.get(codigoMultiploVenda(i.codigo)),codigo:i.codigo,qtd:i.qtd,desc:i.desc}));
  req.body.total=precos.total;req.precosAtualizados=precos;
}

app.use(express.json({ limit: '100mb' }));
// Presença temporária em memória: os sinais não geram linhas no Supabase.
const presencasClientes = new Map();
function limparPresencasClientes(agora = Date.now()) {
  for (const [token,p] of presencasClientes) if (agora-p.em > 180000) presencasClientes.delete(token);
}
function obterPresencaVendedor(codigo) {
  limparPresencasClientes();
  const clientes = new Map();
  for (const p of presencasClientes.values()) if (String(p.vendedor) === String(codigo)) {
    const anterior=clientes.get(p.cnpj);
    const atual={cnpj:p.cnpj,ultimo_sinal:new Date(p.em).toISOString(),montando:p.montando,itens:p.itens||[]};
    if(!anterior || (p.montando && !anterior.montando) || (p.montando===anterior.montando && atual.ultimo_sinal>anterior.ultimo_sinal))clientes.set(p.cnpj,atual);
  }
  return {clientes_ativos:clientes.size,clientes_montando:[...clientes.values()].filter(c=>c.montando).length,janela_minutos:3,clientes:[...clientes.values()]};
}
app.post('/api/cliente/presenca', async (req,res) => {
  res.set('Cache-Control','no-store');
  limparPresencasClientes();
  const token = String(req.body?.token || ''), existente = presencasClientes.get(token);
  if (req.body?.visivel === false) { if(existente)presencasClientes.delete(token);return res.json({ok:true}); }
  const cnpj = String(req.body?.cnpj || '').replace(/\D/g,'');
  if (!/^\d{14}$/.test(cnpj)) return res.status(400).json({ok:false,erro:'Cliente inválido.'});
  const itens=(Array.isArray(req.body?.itens)?req.body.itens:[]).slice(0,100).map(i=>({
    codigo:String(i?.codigo||'').slice(0,40),descricao:String(i?.descricao||'').slice(0,180),
    quantidade:Math.min(1000000,Math.max(0,Math.floor(Number(i?.quantidade)||0)))
  })).filter(i=>i.codigo && i.quantidade>0);
  try {
    if(existente && existente.cnpj === cnpj) {
      existente.em=Date.now();existente.montando=req.body.montando===true;existente.itens=itens;
      return res.json({ok:true,token});
    }
    if(presencasClientes.size>=10000)return res.status(503).json({ok:false});
    const cliente = await cacheConsultas.obter(`vendedor:presenca:${cnpj}`,300000,async()=>{
      const {data,error}=await supabase.from('clientes').select('cnpj,codigo_representante,ativo').eq('cnpj',cnpj).maybeSingle();
      if(error)throw error;return data;
    });
    if(!cliente || cliente.ativo===0 || cliente.ativo===false)return res.status(401).json({ok:false});
    const novoToken=monitorPedidosUUID();
    presencasClientes.set(novoToken,{cnpj,vendedor:cliente.codigo_representante,em:Date.now(),montando:req.body.montando===true,itens});
    res.json({ok:true,token:novoToken});
  }catch{res.status(503).json({ok:false});}
});
app.post(['/api/pedidos/autosave','/api/pedidos'],async(req,res,next)=>{
  try{await validarMultiplosVenda(req.body);await prepararPrecosRascunho(req);next();}catch(e){res.status(e.status||503).json({ok:false,precos:e.precos,erro:e.status?e.message:'Não foi possível validar o pedido. '+erroRotinaPrecos(e)});}
});
// O servidor é código interno, não um recurso do catálogo.
app.use((req,res,next)=>{let nome;try{nome=decodeURIComponent(req.path).replace(/\\/g,'/').split('/').pop().toLowerCase();}catch{return res.sendStatus(400);}if(nome==='server_novo.js')return res.sendStatus(404);next();});
app.use(express.static('.'));
registrarInvalidacaoConsultas(app, cacheConsultas);
registrarAgrupados(app, supabase);
registrarSecoesFamilias(app, supabase);
registrarMetricasVendedor(app, supabase, () => new Date(), cacheConsultas, obterPresencaVendedor);
registrarLeituraPedidosVendedor(app, supabase, cacheConsultas);

app.get('/api/precos/versao',async(_req,res)=>{try{res.set('Cache-Control','no-store');res.json({ok:true,...await controlePrecosRascunhos()});}catch(e){res.status(503).json({ok:false,erro:erroRotinaPrecos(e)});}});
app.post('/api/pedidos/cotar',async(req,res)=>{
  try{
    if(!/^\d{14}$/.test(String(req.body?.cnpj_cliente||''))||!Array.isArray(req.body?.itens)||req.body.itens.length>2000)return res.status(400).json({ok:false,erro:'Cliente e itens inválidos.'});
    const c=await controlePrecosRascunhos();if(!c.ativo)return res.json({ok:true,ativo:false});
    res.json({ok:true,ativo:true,precos:await cotarItensPedido(req.body.cnpj_cliente,req.body.itens)});
  }catch(e){res.status(503).json({ok:false,erro:erroRotinaPrecos(e)});}
});
app.post('/api/admin/rascunhos/atualizar-precos',async(req,res)=>{
  const depois=req.body?.depois_id??0,ate=req.body?.ate_id??null;
  if(!Number.isSafeInteger(depois)||depois<0||ate!==null&&(!Number.isSafeInteger(ate)||ate<depois))return res.status(400).json({ok:false,erro:'Intervalo de atualização inválido.'});
  try{const {data,error}=await supabase.rpc('tabela_atualizar_rascunhos_lote',{p_depois:depois,p_ate:ate,p_limite:5});if(error)throw error;cacheConsultas.invalidarPrefixo('precos:');cacheConsultas.invalidarPrefixo('vendedor:');cacheConsultas.invalidarPrefixo('metricas:');res.json({ok:true,...data});}
  catch(e){res.status(503).json({ok:false,erro:erroRotinaPrecos(e)});}
});

app.get('/api/admin/produtos-multiplos',async(req,res)=>{
  try{const {disponivel,regras}=await carregarMultiplosVenda();res.json({ok:true,disponivel,regras:Object.fromEntries(regras),legados:Object.fromEntries(multiplosLegadosVenda)});}catch(e){res.status(503).json({ok:false,erro:'Não foi possível carregar os múltiplos de venda.'});}
});

app.get('/api/admin/produtos-compatibilidade',async(req,res)=>{
  try{const {disponivel,textos}=await carregarCompatibilidades();res.json({ok:true,disponivel,textos:Object.fromEntries(textos)});}catch(e){res.status(503).json({ok:false,erro:'Não foi possível carregar as compatibilidades.'});}
});
app.put('/api/admin/produtos/compatibilidade',async(req,res)=>{
  const codigo=codigoMultiploVenda(req.body?.codigo),bruto=req.body?.compatibilidade;
  if(!/^[a-z0-9._-]{1,80}$/.test(codigo)||typeof bruto!=='string'||bruto.trim().length>4000)return res.status(400).json({ok:false,erro:'Informe o código e uma compatibilidade de até 4000 caracteres.'});
  const compatibilidade=bruto.trim();
  try{
    const resultado=compatibilidade?await supabase.from('produtos_compatibilidade').upsert({codigo,compatibilidade,atualizado_em:new Date().toISOString()},{onConflict:'codigo'}):await supabase.from('produtos_compatibilidade').delete().eq('codigo',codigo);
    if(resultado.error)throw resultado.error;
    const leitura=await supabase.from('produtos_compatibilidade').select('codigo,compatibilidade').eq('codigo',codigo).maybeSingle();
    if(leitura.error)throw leitura.error;
    if(compatibilidade?leitura.data?.compatibilidade!==compatibilidade:Boolean(leitura.data))throw Object.assign(new Error('O banco não confirmou o texto enviado. Confira a permissão de leitura e gravação da configuração.'),{code:'GRAVACAO_NAO_CONFIRMADA'});
    res.json({ok:true,confirmado:true,codigo,compatibilidade:leitura.data?.compatibilidade||''});
  }catch(e){
    console.error('[COMPATIBILIDADE] Falha na confirmação:',e.code||'SEM_CODIGO');
    const erro=['42P01','PGRST205'].includes(e.code)?'Execute produtos-compatibilidade.sql uma vez no banco para habilitar o campo.':['42501','PGRST301'].includes(e.code)?'O servidor não tem permissão para ler ou gravar a compatibilidade. Confira a chave de serviço e as permissões da tabela.':e.code==='GRAVACAO_NAO_CONFIRMADA'?e.message:'Não foi possível confirmar a gravação da compatibilidade. Tente novamente.';
    res.status(503).json({ok:false,erro});
  }finally{cacheConsultas.invalidarPrefixo('compatibilidade:');cacheConsultas.invalidarPrefixo('publico:');}
});
app.put('/api/admin/produtos/multiplo',async(req,res)=>{
  const codigo=codigoMultiploVenda(req.body?.codigo),multiplo=req.body?.multiplo;
  if(!/^[a-z0-9._-]{1,80}$/.test(codigo)||!(multiplo===null||Number.isSafeInteger(multiplo)&&multiplo>=1&&multiplo<=1000000))return res.status(400).json({ok:false,erro:'Informe o código e um múltiplo inteiro entre 1 e 1000000, ou deixe vazio para usar a regra atual.'});
  try{
    const resultado=multiplo===null?await supabase.from('produtos_multiplos_venda').delete().eq('codigo',codigo):await supabase.from('produtos_multiplos_venda').upsert({codigo,multiplo,atualizado_em:new Date().toISOString()},{onConflict:'codigo'});
    if(resultado.error)throw resultado.error;
    cacheConsultas.invalidarPrefixo('multiplos:');cacheConsultas.invalidarPrefixo('publico:');
    res.json({ok:true,codigo,multiplo,efetivo:multiplo??multiplosLegadosVenda.get(codigo)??1});
  }catch(e){res.status(503).json({ok:false,erro:['42P01','PGRST205'].includes(e.code)?'Habilite a configuração executando produtos-multiplos.sql no banco.':'Não foi possível salvar o múltiplo. A alteração não foi confirmada.'});}
});

const soDigitos = (v) => String(v ?? '').replace(/\D/g, '');
const num = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return v;
  return Number(String(v).replace(/\./g, '').replace(',', '.')) || 0;
};
const upload = multer({ storage: multer.memoryStorage() });

// Clientes Marine: lista de marketing independente dos clientes de login e dos pedidos.
const marketingSessoes=new Map(),marketingTentativas=new Map(),marketingPrevias=new Map();
const marketingSenhaHash=process.env.CLIENTES_MARINE_SENHA_SHA256||'093660178cb8da3c8c46a685571a082fb2b22e0ccfc9923e53cd8b11c065cee5';
const marketingDetalhesHash=process.env.CLIENTES_MARINE_DETALHES_SENHA_SHA256||'bdf5af3771b8e31d2b1245f6ddee30ef1999122a2a81c9e54269e7abcb8b9d61';
const marketingCookie='marine_marketing';
function limparClientesMarine(agora=Date.now()){
  for(const [k,v] of marketingSessoes)if(v.ate<=agora)marketingSessoes.delete(k);
  for(const [k,v] of marketingTentativas)if(v.ate<=agora)marketingTentativas.delete(k);
  for(const [k,v] of marketingPrevias)if(!v.ocupada&&(v.ate<=agora||!marketingSessoes.has(v.sessao)))marketingPrevias.delete(k);
}
function cookieClientesMarine(req,valor,maxAge){
  const seguro=req.secure||String(req.get('x-forwarded-proto')||'').split(',')[0].trim()==='https';
  return `${marketingCookie}=${valor}; Path=/api/clientes-marine; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${seguro?'; Secure':''}`;
}
app.post('/api/clientes-marine/entrar',(req,res)=>{
  res.set('Cache-Control','no-store');limparClientesMarine();
  const ip=String(req.ip||''),agora=Date.now(),tentativa=marketingTentativas.get(ip);
  if(tentativa?.total>=10)return res.status(429).json({ok:false,erro:'Muitas tentativas. Aguarde 15 minutos e tente novamente.'});
  const senha=typeof req.body?.senha==='string'?req.body.senha:'';
  const calculado=monitorPedidosHash('sha256').update(senha.slice(0,201)).digest();
  const correto=/^[a-f0-9]{64}$/.test(marketingSenhaHash)&&senha.length<=200&&marketingTimingSafeEqual(calculado,Buffer.from(marketingSenhaHash,'hex'));
  if(!correto){
    if(marketingTentativas.size>=5000)marketingTentativas.delete(marketingTentativas.keys().next().value);
    marketingTentativas.set(ip,{total:(tentativa?.total||0)+1,ate:tentativa?.ate||agora+900000});
    return res.status(401).json({ok:false,erro:'Senha incorreta.'});
  }
  marketingTentativas.delete(ip);
  if(marketingSessoes.size>=500)return res.status(503).json({ok:false,erro:'Aguarde e tente entrar novamente.'});
  const token=marketingRandomBytes(32).toString('hex');marketingSessoes.set(token,{ate:agora+8*3600000});
  res.set('Set-Cookie',cookieClientesMarine(req,token,8*3600));res.json({ok:true});
});
function protegerClientesMarine(req,res,next){
  res.set('Cache-Control','no-store');limparClientesMarine();
  const token=String(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(marketingCookie+'='))?.slice(marketingCookie.length+1);
  if(!token||!marketingSessoes.has(token))return res.status(401).json({ok:false,erro:'Entre com a senha para acessar os clientes.'});
  if(req.method!=='GET'&&req.get('origin')){
    try{if(new URL(req.get('origin')).host!==req.get('host'))return res.status(403).json({ok:false,erro:'Origem da solicitação inválida.'});}
    catch{return res.status(403).json({ok:false,erro:'Origem da solicitação inválida.'});}
  }
  req.marketingSessao=token;next();
}
app.use('/api/clientes-marine',protegerClientesMarine);
app.post('/api/clientes-marine/detalhes/entrar',(req,res)=>{
  const sessao=marketingSessoes.get(req.marketingSessao),agora=Date.now(),chave='detalhes:'+String(req.ip||'');
  const tentativa=marketingTentativas.get(chave);
  if(tentativa?.total>=10)return res.status(429).json({ok:false,erro:'Muitas tentativas. Aguarde 15 minutos.'});
  const senha=typeof req.body?.senha==='string'?req.body.senha:'';
  const calculado=monitorPedidosHash('sha256').update(senha.slice(0,201)).digest();
  if(!/^[a-f0-9]{64}$/.test(marketingDetalhesHash)||senha.length>200||!marketingTimingSafeEqual(calculado,Buffer.from(marketingDetalhesHash,'hex'))){
    if(marketingTentativas.size>=5000)marketingTentativas.delete(marketingTentativas.keys().next().value);
    marketingTentativas.set(chave,{total:(tentativa?.total||0)+1,ate:tentativa?.ate||agora+900000});
    return res.status(403).json({ok:false,erro:'Senha dos detalhes incorreta.'});
  }
  marketingTentativas.delete(chave);sessao.detalhesAte=agora+15*60000;
  res.json({ok:true,liberado_ate:sessao.detalhesAte});
});
function detalhesClientesMarineLiberados(req,res){
  if((marketingSessoes.get(req.marketingSessao)?.detalhesAte||0)>Date.now())return true;
  res.status(403).json({ok:false,codigo:'DETALHES_BLOQUEADOS',erro:'Informe a senha adicional para abrir os detalhes.'});return false;
}
app.get('/api/clientes-marine/sessao',(_req,res)=>res.json({ok:true}));
app.post('/api/clientes-marine/sair',(req,res)=>{
  marketingSessoes.delete(req.marketingSessao);limparClientesMarine();res.set('Set-Cookie',cookieClientesMarine(req,'',0));res.json({ok:true});
});
function erroClientesMarine(e,importacao=false){
  if(['PGRST202','PGRST205','42P01','42883','42703'].includes(e?.code))return 'Execute o SQL clientes-marine.sql atualizado no Supabase para habilitar esta tela.';
  if(e?.code==='57014'||/statement timeout/i.test(String(e?.message||'')))return 'O Supabase interrompeu a importação por tempo limite (57014). Aplique o ajuste de prazo da função de importação e confirme novamente; a mesma tentativa não duplica os dados.';
  if(e?.code==='P0001'&&/^(Outra importação|A lista contém|A tentativa de importação)/.test(e.message||''))return e.message;
  const codigo=/^[A-Za-z0-9_]{1,30}$/.test(String(e?.code||''))?' Código: '+e.code+'.':'';
  return (importacao?'Não foi possível confirmar a importação. Você pode confirmar novamente; a mesma tentativa não duplica os dados.':'Não foi possível consultar os clientes agora. Tente novamente.')+codigo;
}
function compararMesesClientesMarine(cliente,meses=3){
  if(!cliente.historico_disponivel)return {disponivel:false,status:'sem_historico',percentual:null};
  const inicio=cliente.historico_inicio,fim=cliente.historico_fim;
  const marco=new Date(String(fim).slice(0,7)+'-01T00:00:00Z');
  if(!Number.isFinite(marco.getTime()))return {disponivel:false,status:'sem_base',percentual:null};
  const deslocar=n=>{const d=new Date(marco);d.setUTCMonth(d.getUTCMonth()+n);return d.toISOString().slice(0,10);};
  const diaAnterior=s=>new Date(Date.parse(s+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  const atual={inicio:deslocar(-meses),fim:diaAnterior(deslocar(0))},anterior={inicio:deslocar(-2*meses),fim:diaAnterior(atual.inicio)};
  if(!inicio||inicio>anterior.inicio||fim<atual.fim)return {disponivel:false,status:'sem_base',percentual:null,atual,anterior};
  const somar=p=>{
    let centavos=0,pedidos=0;
    for(const m of cliente.historico_mensal||[])if(m.mes>=p.inicio.slice(0,7)&&m.mes<=p.fim.slice(0,7)){centavos+=Math.round(Number(m.total)*100);pedidos+=Number(m.pedidos);}
    return {...p,total:centavos/100,pedidos,ticket_medio:pedidos?Math.round(centavos/pedidos)/100:null};
  };
  const a=somar(atual),b=somar(anterior);
  const variacao=(novo,antigo)=>antigo>0?Math.round((novo-antigo)*10000/antigo)/100:null;
  const status=b.total===0?(a.total>0?'retomada':'sem_movimento'):a.total>b.total?'crescimento':a.total<b.total?'queda':'estavel';
  return {disponivel:true,status,meses,percentual:variacao(a.total,b.total),percentual_pedidos:variacao(a.pedidos,b.pedidos),percentual_ticket:a.ticket_medio!==null&&b.ticket_medio!==null?variacao(a.ticket_medio,b.ticket_medio):null,atual:a,anterior:b};
}
function perfilClientesMarine(cliente){
  // Classificação de apoio ao marketing, sempre ancorada na data do Excel.
  const referencia=cliente.historico_fim,mesBase=String(referencia||'').slice(0,7);
  const meses=(cliente.historico_mensal||[]).filter(m=>m.pedidos>0&&m.total>0&&m.mes>=String(cliente.historico_inicio||'').slice(0,7)&&m.mes<=mesBase).sort((a,b)=>a.mes.localeCompare(b.mes));
  const pedidos=meses.reduce((n,m)=>n+Number(m.pedidos),0),intervalo=Number(cliente.frequencia_meses);
  const resultado={perfil:'sem_padrao',perfil_nome:'Sem padrão definido',situacao:'sem_padrao',situacao_nome:'Recompra sem prazo definido',referencia,pedidos,meses_com_compra:meses.length,intervalo_dias:null,dias_sem_compra:null,limite_dias:null,motivo:'São necessárias pelo menos 3 compras distribuídas em 3 meses e uma frequência válida para sugerir um padrão.'};
  if(!cliente.ultima_compra&&cliente.ticket_medio==null){return {...resultado,perfil:'sem_compras',perfil_nome:'Sem compras identificadas',situacao:'sem_compras',situacao_nome:'Sem compra identificada',motivo:'Nenhuma compra identificada na base disponível. Isso não comprova que o cliente nunca comprou.'};}
  if(!cliente.historico_disponivel)return {...resultado,motivo:'Importe um Excel com histórico mensal para identificar o perfil.'};
  const dias=Math.floor((Date.parse(referencia+'T00:00:00Z')-Date.parse(String(cliente.ultima_compra).slice(0,10)+'T00:00:00Z'))/86400000);
  if(!Number.isFinite(dias)||dias<0)return {...resultado,motivo:'A data da última compra precisa ser conferida em relação à data do Excel.'};
  resultado.dias_sem_compra=dias;
  const intervalos=meses.slice(1).map((m,i)=>{
    const indice=v=>Number(v.slice(0,4))*12+Number(v.slice(5,7));return indice(m.mes)-indice(meses[i].mes);
  });
  const media=intervalos.reduce((n,v)=>n+v,0)/intervalos.length;
  const dispersao=media>0?Math.sqrt(intervalos.reduce((n,v)=>n+(v-media)**2,0)/intervalos.length)/media:0;
  if(pedidos>=3&&meses.length>=3&&cliente.frequencia_meses!==null&&Number.isFinite(intervalo)&&intervalo>0){
    if(meses.length>=4&&dispersao>0.75){resultado.motivo='Os intervalos entre meses com compra são muito irregulares; não atribuímos um prazo habitual de recompra.';}
    else{
      resultado.perfil=intervalo<=1.5?'frequente':intervalo<=3.5?'periodico':'esporadico';
      resultado.perfil_nome={frequente:'Frequente',periodico:'Periódico',esporadico:'Esporádico'}[resultado.perfil];
      resultado.intervalo_dias=Math.round(intervalo*30);
      resultado.limite_dias=Math.ceil(intervalo*30+Math.max(15,intervalo*30*0.3));
      resultado.situacao=dias>resultado.limite_dias?'atrasado':'habitual';
      resultado.situacao_nome=resultado.situacao==='atrasado'?'Recompra além do habitual':'Dentro do intervalo habitual';
      resultado.motivo='Intervalo médio de '+resultado.intervalo_dias+' dias. O aviso considera tolerância de 30% desse intervalo, com mínimo de 15 dias.';
    }
  }
  if(meses.length>=2&&String(cliente.ultima_compra).slice(0,7)===mesBase){
    const salto=intervalos.at(-1);
    if(salto>=3&&(!(intervalo>0)||salto>intervalo*1.5)){
      resultado.situacao='retorno';resultado.situacao_nome='Voltou a comprar neste mês';
      resultado.motivo+=' Houve compra no mês da base após '+salto+' meses entre os dois últimos meses com compra. Essa leitura mensal é aproximada e não altera a comparação de meses completos.';
    }
  }
  return resultado;
}
function filtrosClientesMarine(query,agora=new Date()){
  const pagina=Number(query.pagina||1);
  if(!Number.isSafeInteger(pagina)||pagina<1||pagina>10000)throw Error('Página inválida.');
  const busca=String(query.busca||'').slice(0,100).replace(/[^\p{L}\p{N}\s@.\-]/gu,' ').replace(/\s+/g,' ').trim();
  const periodo=String(query.periodo||'todos'),email=String(query.email||'todos'),frequencia=String(query.frequencia||'todas'),ordem=String(query.ordem||'recentes');
  if(!['todos','30','90','180','365','mais365'].includes(periodo)||!['todos','com','sem'].includes(email)||!['todas','1','3','6','mais6','sem_media'].includes(frequencia)||!['recentes','nome','maior_ticket','menor_ticket','frequencia'].includes(ordem))throw Error('Filtro inválido.');
  const valor=v=>{if(v===undefined||v==='')return null;const n=Number(v);if(!/^\d+(?:\.\d{1,2})?$/.test(String(v))||!Number.isFinite(n)||n<0||n>1e12)throw Error('Informe valores de ticket válidos.');return n;};
  const movimento=String(query.movimento||'todos'),evolucao=String(query.evolucao||'todas');
  if(!['todos','com','sem','nunca'].includes(movimento)||!['todas','crescimento','queda','estavel','retomada','sem_movimento','sem_historico'].includes(evolucao))throw Error('Filtro inválido.');
  const minimo=valor(query.ticket_min),maximo=valor(query.ticket_max);
  if(minimo!==null&&maximo!==null&&minimo>maximo)throw Error('O ticket mínimo não pode ser maior que o máximo.');
  const hoje=agora.toLocaleDateString('en-CA',{timeZone:'America/Sao_Paulo'});
  const abc=String(query.abc||'todas'),vendedor=String(query.vendedor||'').slice(0,100).replace(/[^\p{L}\p{N}\s.\-]/gu,' ').replace(/\s+/g,' ').trim();
  if(!['todas','A','B','C','SEM_COMPRAS','SEM_BASE'].includes(abc))throw Error('Classe ABC invalida.');
  return {pagina,busca,periodo,email,frequencia,ordem,minimo,maximo,hoje,movimento,evolucao,abc,vendedor};
}
async function listarClientesMarine(filtros,tamanho=100){
  const {pagina,busca,periodo,email,frequencia,ordem,minimo,maximo,hoje,movimento,evolucao,abc,vendedor}=filtros;
    return cacheConsultas.obter('marketing:clientes:'+tamanho+':'+JSON.stringify(filtros),300000,async()=>{
      let consulta=supabase.from('clientes_marine_marketing').select('cnpj,nome,email,frequencia_meses,ticket_medio,ultima_compra,importado_em,historico_disponivel,historico_inicio,historico_fim,historico_mensal,evolucao_status,evolucao_percentual,codigos_cliente,grupo_clientes,cliente_individual,classe_abc,faturamento_periodo,vendedores_responsaveis,vendedores_texto',{count:'exact'}).eq('ativo',true);
      if(busca)consulta=consulta.or(`nome.ilike.%${busca}%,email.ilike.%${busca}%`+(/^\d+$/.test(busca)?`,codigos_cliente.cs.["${busca}"]`:''));
      if(abc&&abc!=='todas')consulta=consulta.eq('classe_abc',abc);
      if(vendedor)consulta=consulta.ilike('vendedores_texto','%'+vendedor+'%');
      if(periodo!=='todos'){
        const limite=new Date(hoje+'T00:00:00Z');limite.setUTCDate(limite.getUTCDate()-Number(periodo==='mais365'?365:periodo));
        consulta=periodo==='mais365'?consulta.lt('ultima_compra',limite.toISOString().slice(0,10)):consulta.gte('ultima_compra',limite.toISOString().slice(0,10));
      }
      if(email==='com')consulta=consulta.neq('email','');else if(email==='sem')consulta=consulta.eq('email','');
      if(minimo!==null)consulta=consulta.gte('ticket_medio',minimo);
      if(maximo!==null)consulta=consulta.lte('ticket_medio',maximo);
      if(['1','3','6'].includes(frequencia))consulta=consulta.lte('frequencia_meses',Number(frequencia));
      else if(frequencia==='mais6')consulta=consulta.gt('frequencia_meses',6);
      else if(frequencia==='sem_media')consulta=consulta.is('frequencia_meses',null);
      if(movimento==='com')consulta=consulta.gt('ticket_medio',0);else if(movimento==='sem')consulta=consulta.is('ticket_medio',null);else if(movimento==='nunca')consulta=consulta.is('ultima_compra',null);
      if(evolucao!=='todas')consulta=consulta.eq('evolucao_status',evolucao);
      if(ordem==='recentes')consulta=consulta.order('ultima_compra',{ascending:false,nullsFirst:false});
      else if(ordem==='maior_ticket'||ordem==='menor_ticket')consulta=consulta.order('ticket_medio',{ascending:ordem==='menor_ticket',nullsFirst:false});
      else if(ordem==='frequencia')consulta=consulta.order('frequencia_meses',{ascending:true,nullsFirst:false});
      const {data,error,count}=await consulta.order('nome').order('cnpj').range((pagina-1)*tamanho,pagina*tamanho-1);
      if(error)throw error;
      return {clientes:(data||[]).map(c=>{const perfil=perfilClientesMarine(c);const {historico_mensal,ticket_medio,faturamento_periodo,cliente_individual,...resumo}=c;return {...resumo,vinculo_revisao:cliente_individual?.vinculo_revisao||'',perfil_compra:perfil};}),total:count||0,pagina,por_pagina:tamanho,atualizado_em:data?.[0]?.importado_em||null,data_referencia:hoje};
    });
}
app.get('/api/clientes-marine/dados',async(req,res)=>{
  let filtros;
  try{filtros=filtrosClientesMarine(req.query);}catch(e){return res.status(400).json({ok:false,erro:e.message});}
  try{
    const resultado=await listarClientesMarine(filtros);
    res.json({ok:true,...resultado});
  }catch(e){res.status(503).json({ok:false,erro:erroClientesMarine(e)});}
});
app.get('/api/clientes-marine/excel',async(req,res)=>{
  let filtros;
  try{filtros=filtrosClientesMarine({...req.query,pagina:1});}catch(e){return res.status(400).json({ok:false,erro:e.message});}
  try{
    const clientes=[];let total=0,versao;
    for(let pagina=1;pagina<=30;pagina++){
      const lote=await listarClientesMarine({...filtros,pagina},1000);
      if(pagina===1){total=lote.total;versao=lote.atualizado_em;}
      if(lote.total!==total||(lote.clientes.length&&lote.atualizado_em!==versao))throw Error('LISTA_ALTERADA');
      clientes.push(...lote.clientes);
      if(clientes.length>=total)break;
      if(!lote.clientes.length)throw Error('LISTA_ALTERADA');
    }
    if(clientes.length!==total)throw Error('LISTA_ALTERADA');
    const titulos=['NOME DO CLIENTE','EMAIL DO CLIENTE','FREQUÊNCIA MÉDIA DE COMPRAS EM MESES','DATA DA ÚLTIMA COMPRA','EVOLUÇÃO DO TOTAL COMPRADO','VARIAÇÃO DO TOTAL (%)','PERFIL DE COMPRA','SITUAÇÃO DE RECOMPRA','BASE DA ANÁLISE'];
    const estados={crescimento:'Crescimento',queda:'Queda',estavel:'Estável',retomada:'Comprou neste período',sem_movimento:'Sem compras nos períodos',sem_base:'Base insuficiente',sem_historico:'Importar histórico'};
    const serial=v=>v?Math.round((Date.parse(String(v).slice(0,10)+'T00:00:00Z')-Date.UTC(1899,11,30))/86400000):null;
    titulos.push('CODIGOS DO CLIENTE','ABRANGENCIA DO RESULTADO','CLASSE ABC','VENDEDOR RESPONSAVEL');
    const ws=XLSX.utils.aoa_to_sheet([titulos,...clientes.map(c=>[c.nome,c.email,c.frequencia_meses,serial(c.ultima_compra),estados[c.evolucao_status]||estados.sem_historico,c.evolucao_percentual??null,c.perfil_compra.perfil_nome,c.perfil_compra.situacao_nome,serial(c.historico_fim),(c.codigos_cliente||[]).join(', '),c.vinculo_revisao?'Individual — vínculo inconsistente; revisar no sistema':c.grupo_clientes?.length>1?'Grupo de '+c.grupo_clientes.length+' empresas: '+c.grupo_clientes.flatMap(m=>m.codigos).join(', '):'Individual',c.classe_abc||'SEM_BASE',c.vendedores_texto||''])]);
    ws['!cols']=[{wch:52},{wch:40},{wch:22},{wch:20},{wch:28},{wch:22},{wch:24},{wch:33},{wch:20}];
    if(clientes.length)ws['!autofilter']={ref:`A1:M${clientes.length+1}`};
    for(let i=2;i<=clientes.length+1;i++)for(const col of ['C','D','F','I'])if(ws[col+i]?.t==='n')ws[col+i].z=['D','I'].includes(col)?'dd/mm/yyyy':'0.00';
    const rotulos={abc:'Classe ABC',vendedor:'Vendedor responsavel',busca:'Busca por nome ou e-mail',periodo:'Última compra (dias; todos = sem limite)',email:'Filtro de e-mail',frequencia:'Intervalo médio em meses',ordem:'Ordenação',minimo:'Ticket mínimo',maximo:'Ticket máximo',movimento:'Compras em 24 meses',evolucao:'Evolução',hoje:'Data de referência dos filtros'};
    const notas=[['INFORMAÇÃO','VALOR'],['Quantidade de clientes',clientes.length],['ABC','Faturamento do periodo do Excel; A primeiros 80%, B proximos 15%, C finais 5%. Grupo conta uma vez. Filtros nao reclassificam. Nao some valores repetidos do mesmo grupo.'],['Abrangência','Todos os clientes dos filtros aplicados, em todas as páginas.'],['Empresas','Marine Sports e Marine Fishing, conforme o Excel importado.'],['Evolução','Últimos 3 meses completos contra os 3 anteriores; mês atual excluído.'],['Perfil e recompra','Sugestões baseadas no histórico até a data final do Excel; não são acompanhamento em tempo real.'],['Limitação','Sem compras identificadas significa ausência na base disponível, não prova de que nunca comprou.'],...Object.entries(rotulos).map(([k,v])=>[v,filtros[k]??'Sem limite'])];
    const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,'Clientes');const info=XLSX.utils.aoa_to_sheet(notas);info['!cols']=[{wch:45},{wch:110}];XLSX.utils.book_append_sheet(wb,info,'Filtros e leitura');
    res.set('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.set('Content-Disposition',`attachment; filename="clientes-marine-filtro-${filtros.hoje}.xlsx"`);
    res.send(XLSX.write(wb,{type:'buffer',bookType:'xlsx',compression:true}));
  }catch(e){res.status(503).json({ok:false,erro:e.message==='LISTA_ALTERADA'?'A lista mudou durante a exportação. Atualize a tela e gere novamente.':erroClientesMarine(e)});}
});
app.get('/api/clientes-marine/cliente/:cnpj',async(req,res)=>{
  if(!detalhesClientesMarineLiberados(req,res))return;
  const cnpj=String(req.params.cnpj||''),meses=Number(req.query.meses||3);
  if(!/^\d{14}$/.test(cnpj)||![1,3,6].includes(meses))return res.status(400).json({ok:false,erro:'Selecione um cliente e um intervalo válido.'});
  try{
    const registro=await cacheConsultas.obter('marketing:clientes:detalhe:'+cnpj,300000,async()=>{
      const {data,error}=await supabase.from('clientes_marine_marketing').select('nome,email,frequencia_meses,ticket_medio,ultima_compra,historico_disponivel,historico_inicio,historico_fim,historico_mensal,codigos_cliente,grupo_clientes,cliente_individual,classe_abc,faturamento_periodo,vendedores_responsaveis,vendedores_texto').eq('cnpj',cnpj).eq('ativo',true).maybeSingle();if(error)throw error;return data;
    });
    if(!registro)return res.status(404).json({ok:false,erro:'Cliente não encontrado na lista atual.'});
    const individual=req.query.visao==='individual'&&registro.grupo_clientes?.length>1&&registro.cliente_individual;const {cliente_individual,...base}=registro;base.vinculo_revisao=cliente_individual?.vinculo_revisao||'';const cliente=individual?{...base,...individual,faturamento_periodo:individual.historico_mensal.reduce((n,m)=>n+Math.round(m.total*100),0)/100}:base;
    res.json({ok:true,cliente,visualizacao:individual?'individual':registro.grupo_clientes?.length>1?'grupo':'individual',perfil_compra:perfilClientesMarine(cliente),comparacao:compararMesesClientesMarine(cliente,meses)});
  }catch(e){res.status(503).json({ok:false,erro:erroClientesMarine(e)});}
});
app.delete('/api/clientes-marine/cliente/:cnpj',async(req,res)=>{
  if(!detalhesClientesMarineLiberados(req,res))return;
  const cnpj=String(req.params.cnpj||'');
  if(!/^\d{14}$/.test(cnpj)||req.body?.confirmar_exclusao!==true)return res.status(400).json({ok:false,erro:'Confirme a exclusão do cliente selecionado.'});
  try{
    const {data,error}=await supabase.from('clientes_marine_marketing').delete().eq('cnpj',cnpj).select('cnpj').maybeSingle();
    if(error)throw error;
    cacheConsultas.invalidarPrefixo('marketing:clientes:');
    res.json({ok:true,excluido:Boolean(data)});
  }catch(e){res.status(503).json({ok:false,erro:e?.code==='42501'?'Habilite a exclusão executando o GRANT DELETE da tabela clientes_marine_marketing no Supabase.':erroClientesMarine(e)});}
});
const marketingUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:12*1024*1024,files:1,fields:2}});
function receberExcelClientesMarine(req,res,next){
  marketingUpload.single('arquivo')(req,res,e=>e?res.status(e.code==='LIMIT_FILE_SIZE'?413:400).json({ok:false,erro:e.code==='LIMIT_FILE_SIZE'?'O Excel deve ter até 12 MB.':'Não foi possível receber o arquivo.'}):next());
}
function lerExcelClientesMarine(buffer){
  const wb=XLSX.read(buffer,{type:'buffer',cellDates:false,sheetRows:200002});
  const ws=wb.Sheets[wb.SheetNames[0]];
  if(!ws?.['!ref'])throw Error('A planilha está vazia.');
  if(XLSX.utils.decode_range(ws['!fullref']||ws['!ref']).e.r>30000)throw Error('A planilha deve ter no máximo 30000 clientes.');
  const linhas=XLSX.utils.sheet_to_json(ws,{header:1,defval:null,raw:true,blankrows:true});
  const normal=v=>String(v??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]+/g,' ').trim();
  const cabecalho=linhas.shift().map(normal);
  const campos=['NOME DO CLIENTE','EMAIL DO CLIENTE','FREQUENCIA MEDIA DE COMPRAS EM MESES','TICKET MEDIO DO PEDIDO','DATA DA ULTIMA COMPRA','CNPJ'];
  if(campos.some(c=>cabecalho.filter(v=>v===c).length!==1))throw Error('Use o Excel gerado em gererclientes.html, com os cinco campos e o CNPJ interno.');
  const indices=campos.map(c=>cabecalho.indexOf(c)),clientes=[],vistos=new Set();
  let informacoes=null;
  if(wb.Sheets.Informacoes){
    const meta=Object.fromEntries(XLSX.utils.sheet_to_json(wb.Sheets.Informacoes,{header:1,raw:true}).slice(1).map(r=>[String(r[0]),String(r[1]??'')]));
    if(!['2','3','4'].includes(meta.VERSAO)||!/^\d{4}-\d{2}-\d{2}$/.test(meta.INICIO)||!/^\d{4}-\d{2}-\d{2}$/.test(meta.FIM)||meta.INICIO>meta.FIM||!wb.Sheets['Historico mensal'])throw Error('A planilha contém informações de histórico inválidas. Gere novamente no CRM.');
    if(['3','4'].includes(meta.VERSAO)&&!['CODIGOS DO CLIENTE','CODIGOS VINCULADOS','GRUPO JSON'].every(c=>cabecalho.filter(v=>v===c).length===1))throw Error('As colunas de vínculos estão incompletas. Gere novamente no CRM.');
    if(meta.VERSAO==='4'&&(!['CLASSE ABC','FATURAMENTO TOTAL DO PERIODO','VENDEDORES JSON'].every(c=>cabecalho.filter(v=>v===c).length===1)||!['PARETO_80_95_GRUPOS','SEM_BASE'].includes(meta.ABC_METODO)))throw Error('Classificação ABC incompleta. Gere novamente no CRM.');
    informacoes={inicio:meta.INICIO,fim:meta.FIM,versao:meta.VERSAO};
  }
  const numero=(v,opcional)=>{
    if(v===null||v===undefined||String(v).trim()===''){if(opcional)return null;throw Error('ticket médio não informado. Gere novamente o Excel do CRM.');}
    if(typeof v!=='number'&&!/^\d+(?:[.,]\d+)?$/.test(String(v).trim()))throw Error('valor numérico inválido.');
    const n=typeof v==='number'?v:Number(String(v).replace(',','.'));
    if(!Number.isFinite(n)||n<0||n>1e12)throw Error('valor numérico inválido.');return n;
  };
  const data=v=>{
    let ano,mes,dia;
    if(typeof v==='number'){const p=XLSX.SSF.parse_date_code(v);if(p){ano=p.y;mes=p.m;dia=p.d;}}
    else{const s=String(v??'').trim(),iso=s.match(/^(\d{4})-(\d{2})-(\d{2})$/),br=s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);if(iso)[,ano,mes,dia]=iso;else if(br)[,dia,mes,ano]=br;}
    if(!ano||Number(ano)<1900||Number(ano)>2200)throw Error('data da última compra inválida.');
    const iso=`${ano}-${String(mes).padStart(2,'0')}-${String(dia).padStart(2,'0')}`,d=new Date(iso+'T00:00:00Z');
    if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==iso)throw Error('data da última compra inválida.');return iso;
  };
  if(informacoes){
    informacoes.inicio=data(informacoes.inicio);informacoes.fim=data(informacoes.fim);
    if(Date.parse(informacoes.fim)-Date.parse(informacoes.inicio)>740*86400000)throw Error('A planilha contém uma janela de histórico maior que 24 meses. Gere novamente no CRM.');
  }
  const vendedores=v=>{
    if(v===undefined||v===null)return [];
    if(!Array.isArray(v)||v.length>100)throw Error('Lista de vendedores inválida.');
    const mapa=new Map();for(const r of v){if(!r||typeof r.codigo!=='string'||!/^\d{0,20}$/.test(r.codigo)||typeof r.nome!=='string'||r.nome.length>200||!r.codigo&&!r.nome.trim())throw Error('Vendedor inválido.');const item={codigo:r.codigo,nome:r.nome.trim()};mapa.set(item.codigo+':'+item.nome,item);}
    return [...mapa.values()].sort((a,b)=>a.codigo.localeCompare(b.codigo)||a.nome.localeCompare(b.nome));
  };
  for(let i=0;i<linhas.length;i++){
    if(linhas[i].every(v=>v===null||String(v).trim()===''))continue;
    try{
      const [nomeRaw,emailRaw,freqRaw,ticketRaw,dataRaw,cnpjRaw]=indices.map(j=>linhas[i][j]);
      const documento=String(cnpjRaw??'').replace(/\D/g,''),cnpj=documento.padStart(14,'0');
      if(documento.length<12||documento.length>14||/^(\d)\1{13}$/.test(cnpj))throw Error('CNPJ interno ausente ou inválido.');
      if(vistos.has(cnpj))throw Error('CNPJ repetido. Gere novamente a lista no CRM.');
      const nome=String(nomeRaw??'').trim(),email=String(emailRaw??'').trim();
      if(!nome||nome.length>300||email.length>500)throw Error('nome ou e-mail inválido.');
      const frequencia_meses=numero(freqRaw,true),ticket_medio=numero(ticketRaw,Boolean(informacoes));
      if(ticket_medio!==null&&ticket_medio<=0)throw Error('ticket médio precisa ser maior que zero.');
      const ultima_compra=informacoes&&(dataRaw===null||dataRaw===undefined||dataRaw==='')?null:data(dataRaw);
      const codigosRaw=String(linhas[i][cabecalho.indexOf('CODIGOS DO CLIENTE')]||'').trim();
      if(codigosRaw&&!/^\d+(?:,\s*\d+)*$/.test(codigosRaw))throw Error('Códigos de cliente inválidos.');
      const grupoRaw=linhas[i][cabecalho.indexOf('GRUPO JSON')];
      let grupo=null;if(grupoRaw){if(!informacoes||typeof grupoRaw!=='string'||grupoRaw.length>32000)throw Error('Grupo inválido.');try{grupo=JSON.parse(grupoRaw);}catch{throw Error('Grupo inválido.');}}
      const revisao=String(linhas[i][cabecalho.indexOf('VINCULO PARA REVISAO')]||'').trim();
      if(revisao.length>200||revisao&&grupo)throw Error('Revisão de vínculo incompatível com grupo consolidado. Gere novamente no CRM.');
      let responsaveis=[];const vendedorRaw=linhas[i][cabecalho.indexOf('VENDEDORES JSON')];if(vendedorRaw){try{responsaveis=vendedores(JSON.parse(vendedorRaw));}catch{throw Error('Vendedores inválidos.');}}
      const classe_abc=informacoes?.versao==='4'?String(linhas[i][cabecalho.indexOf('CLASSE ABC')]||''):'SEM_BASE';
      if(!['A','B','C','SEM_COMPRAS','SEM_BASE'].includes(classe_abc))throw Error('Classe ABC inválida.');
      const faturamentoArquivo=informacoes?.versao==='4'?numero(linhas[i][cabecalho.indexOf('FATURAMENTO TOTAL DO PERIODO')],true):null;
      clientes.push({cnpj,nome,email,frequencia_meses,ticket_medio,ultima_compra,classe_abc,vendedores_responsaveis:responsaveis,_faturamento_arquivo:faturamentoArquivo,codigos_cliente:codigosRaw?codigosRaw.split(/,\s*/):[],grupo_clientes:[],cliente_individual:revisao?{vinculo_revisao:revisao}:null,_grupo:grupo,historico_disponivel:Boolean(informacoes),historico_inicio:informacoes?.inicio||null,historico_fim:informacoes?.fim||null,historico_mensal:[],pedidos_periodo:null,evolucao_status:'sem_historico',evolucao_percentual:null});vistos.add(cnpj);
    }catch(e){throw Error(`Linha ${i+2}: ${e.message}`);}
  }
  if(!clientes.length)throw Error('A planilha não contém clientes. Nenhum dado foi alterado.');
  if(informacoes){
    const sheet=wb.Sheets['Historico mensal'];
    if(XLSX.utils.decode_range(sheet['!fullref']||sheet['!ref']).e.r>200000)throw Error('A planilha excede o limite de histórico.');
    const rows=XLSX.utils.sheet_to_json(sheet,{header:1,raw:true,defval:null}),titulo=(rows.shift()||[]).map(normal);
    if(['CNPJ','MES','PEDIDOS','VALOR TOTAL'].some((v,i)=>titulo[i]!==v))throw Error('A planilha contém um histórico incompatível.');
    const mapa=new Map(clientes.map(c=>[c.cnpj,c])),mesesVistos=new Set();
    for(const row of rows){
      if(row.every(v=>v===null||String(v).trim()===''))continue;
      const cnpj=String(row[0]??'').replace(/\D/g,'').padStart(14,'0'),mes=String(row[1]??''),pedidos=Number(row[2]),total=numero(row[3],false),c=mapa.get(cnpj),chave=cnpj+':'+mes;
      if(!c||!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)||mes<informacoes.inicio.slice(0,7)||mes>informacoes.fim.slice(0,7)||!Number.isSafeInteger(pedidos)||pedidos<=0||total<=0||mesesVistos.has(chave))throw Error('A planilha contém histórico duplicado, incompleto ou incompatível. Gere novamente no CRM.');
      mesesVistos.add(chave);c.historico_mensal.push({mes,pedidos,total});
    }
    for(const c of clientes){
      c.historico_mensal.sort((a,b)=>a.mes.localeCompare(b.mes));c.pedidos_periodo=c.historico_mensal.reduce((n,m)=>n+m.pedidos,0);
      if((c.pedidos_periodo>0)!==(c.ticket_medio!==null)||c.pedidos_periodo>0&&!c.ultima_compra)throw Error('A planilha contém divergência entre cadastro e histórico. Gere novamente no CRM.');
      if(c.pedidos_periodo){const total=c.historico_mensal.reduce((n,m)=>n+Math.round(m.total*100),0),ticket=Math.round(total/c.pedidos_periodo)/100;if(Math.abs(ticket-c.ticket_medio)>.011)throw Error('A planilha contém ticket diferente do histórico mensal. Gere novamente no CRM.');}
      const comparacao=compararMesesClientesMarine(c);c.evolucao_status=comparacao.status;c.evolucao_percentual=comparacao.percentual;
    }
  }
  const gruposVistos=new Map();
  for(const c of clientes){
    const g=c._grupo;delete c._grupo;if(!g)continue;
    if(!Array.isArray(g.clientes)||g.clientes.length<2||g.clientes.length>200||!g.resumo||!Array.isArray(g.resumo.historico_mensal)||g.resumo.historico_mensal.length>26)throw Error('Grupo de clientes inválido.');
    const membros=g.clientes.map(m=>{
      if(!/^\d{14}$/.test(m.cnpj)||/^(\d)\1{13}$/.test(m.cnpj)||typeof m.nome!=='string'||!m.nome.trim()||m.nome.length>300||!Array.isArray(m.codigos)||!m.codigos.length||m.codigos.length>20||m.codigos.some(k=>!/^\d+$/.test(k)))throw Error('Identificação de empresa vinculada inválida.');
      return {cnpj:m.cnpj,nome:m.nome,codigos:[...new Set(m.codigos)].sort(),vendedores_responsaveis:vendedores(m.vendedores_responsaveis)};
    }).sort((a,b)=>a.cnpj.localeCompare(b.cnpj));
    if(new Set(membros.map(m=>m.cnpj)).size!==membros.length||!membros.some(m=>m.cnpj===c.cnpj))throw Error('Grupo duplicado ou sem o cliente selecionado.');
    const meses=new Set(),historico=g.resumo.historico_mensal.map(m=>{
      if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(m.mes)||m.mes<informacoes.inicio.slice(0,7)||m.mes>informacoes.fim.slice(0,7)||meses.has(m.mes)||!Number.isSafeInteger(m.pedidos)||m.pedidos<=0)throw Error('Histórico de grupo inválido.');
      meses.add(m.mes);const total=numero(m.total,false);if(total<=0)throw Error('Total do grupo inválido.');return {mes:m.mes,pedidos:m.pedidos,total};
    }).sort((a,b)=>a.mes.localeCompare(b.mes));
    const pedidos=historico.reduce((s,m)=>s+m.pedidos,0),total=historico.reduce((s,m)=>s+Math.round(m.total*100),0),ultima=g.resumo.ultima_compra===null?null:data(g.resumo.ultima_compra);
    if(ultima&&ultima>informacoes.fim||pedidos>0&&!ultima)throw Error('Última compra do grupo inválida.');
    const resumo={frequencia_meses:numero(g.resumo.frequencia_meses,true),ticket_medio:pedidos?Math.round(total/pedidos)/100:null,ultima_compra:ultima,historico_mensal:historico,pedidos_periodo:pedidos};
    const assinatura=JSON.stringify({membros,resumo});for(const m of membros){if(gruposVistos.has(m.cnpj)&&gruposVistos.get(m.cnpj)!==assinatura)throw Error('Empresas com grupos divergentes no arquivo.');gruposVistos.set(m.cnpj,assinatura);}
    for(const m of c.historico_mensal){const mensal=historico.find(x=>x.mes===m.mes);if(!mensal||mensal.pedidos<m.pedidos||Math.round(mensal.total*100)<Math.round(m.total*100))throw Error('O consolidado não inclui as compras individuais.');}
    c.cliente_individual={frequencia_meses:c.frequencia_meses,ticket_medio:c.ticket_medio,ultima_compra:c.ultima_compra,historico_mensal:c.historico_mensal,pedidos_periodo:c.pedidos_periodo,vendedores_responsaveis:c.vendedores_responsaveis};
    c.grupo_clientes=membros;c.vendedores_responsaveis=vendedores(membros.flatMap(m=>m.vendedores_responsaveis));Object.assign(c,resumo);const comparacao=compararMesesClientesMarine(c);c.evolucao_status=comparacao.status;c.evolucao_percentual=comparacao.percentual;
  }
  const classesGrupos=new Map();
  for(const c of clientes){
    c.faturamento_periodo=c.historico_disponivel?c.historico_mensal.reduce((s,m)=>s+Math.round(m.total*100),0)/100:null;
    if(informacoes?.versao==='4'&&(c._faturamento_arquivo===null||Math.round(c._faturamento_arquivo*100)!==Math.round(c.faturamento_periodo*100)||c.faturamento_periodo===0&&c.classe_abc!=='SEM_COMPRAS'||c.faturamento_periodo>0&&!['A','B','C','SEM_BASE'].includes(c.classe_abc)))throw Error('Faturamento ou classe ABC diverge do histórico. Gere novamente no CRM.');
    delete c._faturamento_arquivo;
    if(c.grupo_clientes.length){const chave=c.grupo_clientes.map(m=>m.cnpj).join(':');if(classesGrupos.has(chave)&&classesGrupos.get(chave)!==c.classe_abc)throw Error('Empresas do mesmo grupo com classes ABC divergentes.');classesGrupos.set(chave,c.classe_abc);}
    if(c.faturamento_periodo===0)c.classe_abc='SEM_COMPRAS';
    c.vendedores_texto=c.vendedores_responsaveis.map(v=>[v.codigo,v.nome].filter(Boolean).join(' - ')).join('; ');
  }
  return clientes;
}
app.post('/api/clientes-marine/importacao/conferir',receberExcelClientesMarine,(req,res)=>{
  if(!req.file||!String(req.file.originalname||'').toLowerCase().endsWith('.xlsx'))return res.status(400).json({ok:false,erro:'Selecione o arquivo .xlsx gerado no CRM.'});
  limparClientesMarine();
  try{
    const publico=String(req.body?.publico||'todos_com_email');
    if(!['todos_com_email','compradores'].includes(publico))throw Error('A planilha requer um público válido para importação.');
    const todos=lerExcelClientesMarine(req.file.buffer),linhas=todos.filter(c=>publico==='todos_com_email'?Boolean(c.email.trim()):(c.grupo_clientes?.length>1&&c.cliente_individual?c.cliente_individual.ticket_medio:c.ticket_medio)!==null);
    if(!linhas.length)throw Error('A planilha não contém clientes para o público selecionado.');
    for(const [k,p] of marketingPrevias)if(p.sessao===req.marketingSessao&&!p.ocupada)marketingPrevias.delete(k);
    if(marketingPrevias.size>=5)return res.status(503).json({ok:false,erro:'Há outras planilhas em conferência. Aguarde alguns minutos.'});
    const token=marketingRandomBytes(32).toString('hex'),importacao=monitorPedidosUUID();
    marketingPrevias.set(token,{sessao:req.marketingSessao,ate:Date.now()+600000,linhas,importacao,arquivo:String(req.file.originalname).replace(/[\\/]/g,'_').slice(0,200),sha256:monitorPedidosHash('sha256').update(req.file.buffer).digest('hex')});
    res.json({ok:true,token,total:linhas.length,ignorados:todos.length-linhas.length,sem_email:linhas.filter(c=>!c.email).length,historico:linhas.some(c=>c.historico_disponivel),previa:linhas.slice(0,5).map(({cnpj,...c})=>c)});
  }catch(e){res.status(400).json({ok:false,erro:e.message.startsWith('Linha ')||/^(Use o Excel|A planilha)/.test(e.message)?e.message:'Não foi possível ler o Excel. Use o arquivo gerado no CRM.'});}
});
app.post('/api/clientes-marine/importacao/confirmar',async(req,res)=>{
  const previa=marketingPrevias.get(String(req.body?.token||''));
  if(!previa||previa.sessao!==req.marketingSessao)return res.status(410).json({ok:false,erro:'A conferência expirou. Selecione e confira a planilha novamente.'});
  if(previa.confirmada)return res.json({ok:true,...previa.confirmada});
  if(previa.ocupada)return res.status(409).json({ok:false,erro:'A importação está em andamento. Aguarde.'});
  previa.ocupada=true;
  try{
    const enviados=previa.enviados||0,total=previa.linhas.length;
    const preparando=enviados<total;
    const {data,error}=await supabase.rpc(preparando?'tabela_preparar_clientes_marketing':'tabela_concluir_clientes_marketing',preparando?{
      p_clientes:previa.linhas.slice(enviados,enviados+250),p_importacao:previa.importacao,p_arquivo:previa.arquivo,p_sha256:previa.sha256,p_numero:enviados/250,p_quantidade:total
    }:{p_importacao:previa.importacao});
    if(error)throw error;
    if(preparando&&!data?.finalizada){
      const recebidos=Math.min(enviados+250,total);
      if(Number(data?.recebidos)!==recebidos)throw Error('Lote não confirmado.');
      previa.enviados=recebidos;previa.ate=Date.now()+600000;
      return res.json({ok:true,em_andamento:true,recebidos,total});
    }
    if(!data||Number(data.importados)!==previa.linhas.length)throw Error('Retorno da importação não confirmado.');
    cacheConsultas.invalidarPrefixo('marketing:clientes:');previa.confirmada=data;previa.linhas=null;
    res.json({ok:true,...data});
  }catch(e){
    const codigo=/^[A-Za-z0-9_]{1,30}$/.test(String(e?.code||''))?String(e.code):'SEM_CODIGO';
    console.error('[CLIENTES_MARINE_IMPORTACAO]',JSON.stringify({codigo,quantidade:previa.linhas?.length||0,timeout:codigo==='57014'||/statement timeout/i.test(String(e?.message||''))}));
    res.status(503).json({ok:false,erro:erroClientesMarine(e,true)});
  }
  finally{previa.ocupada=false;}
});

// ==========================================
// IMPORTAÇÕES
// ==========================================

// IMPORTAR PLANILHA DO SISTEMA
// Salva ordem_excel = posição da linha na planilha (linha 2 = 1, linha 3 = 2, ...)
app.post('/api/importar/sistema', upload.single('arquivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ erro: 'Nenhum arquivo enviado.' });
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    
    // 1. Encontra a aba GERAL
    const nomeAbaGeral = wb.SheetNames.find(n => n.trim().toUpperCase() === 'GERAL');
    if (!nomeAbaGeral) return res.status(400).json({ erro: 'Aba GERAL não encontrada.' });
    const linhas = XLSX.utils.sheet_to_json(wb.Sheets[nomeAbaGeral], { defval: '' });
    
    // 2. Encontra a aba ESTOQUE (opcional)
    const nomeAbaEstoque = wb.SheetNames.find(n => n.trim().toUpperCase() === 'ESTOQUE');
    const mapaEstoque = new Map();
    
    if (nomeAbaEstoque) {
      const estoqueRows = XLSX.utils.sheet_to_json(wb.Sheets[nomeAbaEstoque], { defval: '' });
      
      if (estoqueRows.length > 0) {
        console.log('📋 Colunas da aba Estoque:', Object.keys(estoqueRows[0]));
      }
      
      for (const r of estoqueRows) {
        const codOriginal = String(r['Cod. Produto'] ?? r['Código'] ?? r['codigo'] ?? '').trim();
        const codNormalizado = String(parseInt(codOriginal));
        const qtd = r['QTD'] ?? r['Qtd'] ?? r['Estoque'] ?? r['ESTOQUE'] ?? 0;
        
        if (codOriginal) {
          mapaEstoque.set(codNormalizado, num(qtd));
        }
      }
      console.log(`✅ Aba de estoque encontrada. ${mapaEstoque.size} produtos com saldo.`);
    } else {
      console.log(`⚠️ Aba "Estoque" não encontrada. Usando coluna "Estoque" da aba GERAL.`);
    }

    // Compara com o cadastro ANTES da importação; nunca com o saldo já atualizado.
    const anteriores = new Map();
    for (let inicio = 0; ; inicio += 200) {
      const { data, error } = await supabase.from('itens_sistema')
        .select('codigo,estoque,is_lancamento,is_chegou,lancamento_em,chegou_em')
        .order('codigo', { ascending: true }).range(inicio, inicio + 199);
      if (error) throw error;
      (data || []).forEach(item => anteriores.set(codigoNovidades(item.codigo), item));
      if (!data || data.length < 200) break;
    }
    const agoraImportacao = new Date().toISOString();
    let novos = 0, chegaram = 0;
    let inseridos = 0;
    let comEstoque = 0;
    let ordem = 0;
    const preparados=new Map();

    // Pega a data de hoje no formato YYYY-MM-DD (Fuso de Brasília)
    const dataHoje = new Date(new Date().toLocaleString("en-US", {timeZone: "America/Sao_Paulo"})).toISOString().split('T')[0];

    for (const r of linhas) {
      ordem++; // 👈 posição da linha no Excel: 1, 2, 3...
      
      const codigoOriginal = String(r['Código'] ?? r['codigo'] ?? '').trim();
      if (!codigoOriginal) continue;
      
      const codigoNormalizado = String(parseInt(codigoOriginal));
      
      // Estoque: prioriza aba ESTOQUE; se não existir, usa coluna "Estoque" da GERAL
      let estoque = mapaEstoque.get(codigoNormalizado);
      if (estoque === undefined) {
        estoque = num(r['Estoque'] ?? r['ESTOQUE'] ?? r['estoque'] ?? 0);
      }
      
      if (estoque > 0) comEstoque++;
      
      const item = {
        codigo: anteriores.get(codigoNovidades(codigoOriginal))?.codigo || codigoOriginal,
        cod_barras: soDigitos(r['Cod.Barra'] ?? r['cod_barras'] ?? ''),
        descricao: String(r['Descrição'] ?? r['descricao'] ?? '').trim(),
        estoque: estoque,
        preco_venda: num(r['P/Venda'] ?? r['preco_venda'] ?? 0),
        ordem_excel: ordem, // 👈 ordem da linha no Excel
        ativo: 1,
        atualizado_em: new Date().toISOString(),
        ...detectarDestaques(anteriores.get(codigoNovidades(codigoOriginal)), estoque, anteriores.size > 0, agoraImportacao)
      };
      
      preparados.set(item.codigo,item);
      inseridos++;
      if (item.lancamento_em === agoraImportacao) novos++;
      if (item.chegou_em === agoraImportacao) chegaram++;

      // 👇 SALVA NO HISTÓRICO 👇
      // Usa UPSERT para o caso de importar duas planilhas no mesmo dia (não duplica, apenas atualiza)
      // 👆 FIM DO HISTÓRICO 👆
    }
    
    if(!preparados.size)return res.status(400).json({ok:false,erro:'Nenhum produto válido na planilha. A base não foi alterada.'});
    const {data:importacao,error:erroImportacao}=await supabase.rpc('tabela_importar_precos',{p_itens:[...preparados.values()],p_lista_completa:req.body?.lista_completa==='1',p_data:dataHoje});
    if(erroImportacao)throw erroImportacao;
    cacheConsultas.invalidarPrefixo('precos:');cacheConsultas.invalidarPrefixo('vendedor:');cacheConsultas.invalidarPrefixo('metricas:');
    res.json({ ok: true, inseridos:importacao.inseridos, comEstoque, novos, chegaram,rascunhos:importacao.rascunhos,ausentes_esgotados:importacao.ausentes_esgotados });
  } catch (e) { 
    console.error("Erro importação sistema:", e);
    res.status(500).json({ erro: erroRotinaPrecos(e) });
  }
});

app.get('/api/admin/historico-estoque', async (req, res) => {
  try {
    const busca = String(req.query.busca || '').trim().toLocaleLowerCase('pt-BR');
    const paginaSolicitada = Math.max(1, parseInt(req.query.pagina, 10) || 1);
    const porPagina = 50;
    // Pagina também as leituras do Supabase para não perder linhas no limite padrão.
    async function lerTodos(tabela, campos, ordenar) {
      const resultado = [];
      const lote = 200;
      for (let inicio = 0; ; inicio += lote) {
        let consulta = supabase.from(tabela).select(campos);
        for (const campo of ordenar) consulta = consulta.order(campo, { ascending: true });
        const { data, error } = await consulta.range(inicio, inicio + lote - 1);
        if (error) throw error;
        resultado.push(...(data || []));
        if (!data || data.length < lote) break;
      }
      return resultado;
    }
    const [registros, itens] = await Promise.all([
      lerTodos('historico_estoque', 'codigo_produto,data_importacao,estoque', ['data_importacao', 'codigo_produto']),
      lerTodos('itens_sistema', 'codigo,descricao', ['codigo'])
    ]);
    const descricoes = new Map(itens.map(item => [String(item.codigo), item.descricao || '']));
    const datas = [...new Set(registros.map(reg => reg.data_importacao))].sort();
    const produtos = new Map();
    for (const reg of registros) {
      const codigo = String(reg.codigo_produto);
      const descricao = descricoes.get(codigo) || '';
      if (busca && !codigo.toLowerCase().includes(busca) && !descricao.toLocaleLowerCase('pt-BR').includes(busca)) continue;
      if (!produtos.has(codigo)) produtos.set(codigo, { codigo, descricao, historico: {} });
      const valor = reg.estoque == null || String(reg.estoque).trim() === '' ? null : Number(reg.estoque);
      produtos.get(codigo).historico[reg.data_importacao] = Number.isFinite(valor) ? valor : null;
    }
    let lista = [...produtos.values()].sort((a, b) => a.codigo.localeCompare(b.codigo, 'pt-BR', { numeric: true }));
    if (req.query.apenas_zerados === '1') {
      lista = lista.filter(prod => {
        const ultimaData = Object.keys(prod.historico).sort().pop();
        return prod.historico[ultimaData] === 0;
      });
    }
    const total = lista.length;
    const paginas = Math.max(1, Math.ceil(total / porPagina));
    const pagina = Math.min(paginaSolicitada, paginas);
    const selecionados = lista.slice((pagina - 1) * porPagina, pagina * porPagina);
    return res.json({ ok: true, datas, produtos: selecionados, total, pagina, paginas,
      historico: selecionados.flatMap(prod => Object.entries(prod.historico).map(([data_importacao, estoque]) => ({ codigo_produto: prod.codigo, data_importacao, estoque }))) });
    
  } catch (e) {
    console.error('Erro no histórico:', e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// IMPORTAÇÃO DE SCRAPING
// ==========================================
app.post('/api/importar/scraping', upload.single('arquivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ erro: 'Nenhum arquivo enviado.' });
    
    const dados = JSON.parse(req.file.buffer.toString('utf8'));
    const lista = Array.isArray(dados) ? dados : (dados.produtos || []);

    const limpaZero = (v) => String(v ?? '').trim().replace(/^0+/, '');
    const mapaLote = new Map();

    for (const p of lista) {
      const variacoes = (p.variacoes && p.variacoes.length > 0) ? p.variacoes : [p];

      // Tenta inferir o grupo caso 'p.grupo' venha vazio no JSON
      let grupoDetectado = (p.grupo || '').trim();
      let subgrupoDetectado = (p.subgrupo || p.categoria || '').trim();

      if (!grupoDetectado) {
        const descUpper = (p.descricao_longa || p.titulo || p.nome || '').toUpperCase();
        if (descUpper.includes('ALICATE')) grupoDetectado = 'ALICATES';
        else if (descUpper.includes('CAMISA') || descUpper.includes('VESTUARIO') || descUpper.includes('BONÉ')) grupoDetectado = 'VESTUARIO E ACESSORIOS';
        else if (descUpper.includes('ANZOL')) grupoDetectado = 'ANZOIS';
        else if (descUpper.includes('ISCA')) grupoDetectado = 'ISCAS ARTIFICIAIS';
      }

      for (const v of variacoes) {
        const codVar = limpaZero(v.codigo || p.codigo);
        if (!codVar) continue;

        const { imagem, codigo, cod_barras, ...atributos } = v;

        const payload = {
          site: p.site || 'marine',
          marca: p.marca || '',
          descricao_longa: p.descricao_longa || p.nome || '',
          url_origem: p.url_origem || '',
          codigo: codVar,
          cod_barras: typeof soDigitos === 'function' ? soDigitos(cod_barras || p.cod_barras) : String(cod_barras || p.cod_barras || '').replace(/\D/g, ''),
          imagem_url: imagem || p.imagem_url || '',
          atributos_json: JSON.stringify(atributos || {}),
          data_scraping: new Date().toISOString()
        };

        // APENAS ATUALIZA GRUPO/SUBGRUPO SE ELES VIEREM PREENCHIDOS
        // (Evita sobrescrever categorias existentes no banco com valores vazios)
        if (grupoDetectado) payload.grupo = grupoDetectado;
        if (subgrupoDetectado) payload.subgrupo = subgrupoDetectado;

        mapaLote.set(codVar, payload);
      }
    }

    const batch = Array.from(mapaLote.values());

    if (batch.length > 0) {
      const { error } = await supabase
        .from('scraping_produtos')
        .upsert(batch, { onConflict: 'codigo' });
        
      if (error) throw new Error(error.message);
    }

    res.json({ ok: true, inseridos: batch.length });
  } catch (e) { 
    console.error('Erro na importação do scraping:', e);
    res.status(500).json({ erro: e.message }); 
  }
});
// ==========================================
// STATUS
// ==========================================
app.get('/api/status', async (req, res) => {
  try {
    const { count: sisCount, error: errSisCount } = await supabase
      .from('itens_sistema')
      .select('*', { count: 'exact', head: true });

    const { count: scrCount, error: errScrCount } = await supabase
      .from('scraping_produtos')
      .select('*', { count: 'exact', head: true });

    if (errSisCount || errScrCount) {
      throw new Error(errSisCount?.message || errScrCount?.message);
    }

    let todosSisData = [];
    let de = 0;
    let temMais = true;
    while (temMais) {
      const { data, error } = await supabase.from('itens_sistema').select('codigo').range(de, de + 999);
      if (error) throw error;
      if (data && data.length > 0) { todosSisData.push(...data); de += 1000; }
      else { temMais = false; }
    }

    let todosScrData = [];
    de = 0;
    temMais = true;
    while (temMais) {
      const { data, error } = await supabase.from('scraping_produtos').select('codigo').range(de, de + 999);
      if (error) throw error;
      if (data && data.length > 0) { todosScrData.push(...data); de += 1000; }
      else { temMais = false; }
    }

    const norm = c => String(c ?? '').trim().replace(/^0+/, '').toLowerCase();
    const scrCodigosSet = new Set(todosScrData.map(s => norm(s.codigo)).filter(Boolean));

    let cruzados = 0;
    todosSisData.forEach(s => {
      const cod = norm(s.codigo);
      if (cod && scrCodigosSet.has(cod)) cruzados++;
    });

    res.json({
      ok: true,
      itens_sistema: sisCount || 0,
      scraping_produtos: scrCount || 0,
      cruzados
    });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// ESTOQUE POR SUBGRUPO / FAMÍLIA + ORDEM
// ==========================================
app.get('/api/estoque-subgrupos', async (req, res) => {
  try {
    // 👇 agora traz ordem_excel
    const { data: itens } = await supabase
      .from('itens_sistema')
      .select('codigo, estoque, ordem_excel')
      .eq('ativo', 1);
    
    const mapaEstoque = {};
    const mapaOrdem = {};
    if (itens) {
      itens.forEach(it => {
        const cod = String(parseInt(it.codigo));
        mapaEstoque[cod] = Number(it.estoque) || 0;
        mapaOrdem[cod] = Number(it.ordem_excel) || 999999;
      });
    }

    const { data: familias } = await supabase.from('catalogo_familias').select('id, itens, subgrupos');
    
    const estoquePorFamilia = {};
    const estoquePorSubgrupo = {};
    const ordemPorSubgrupo = {}; // 👈 NOVO

    if (familias) {
      familias.forEach(fam => {
        const codigosFam = JSON.parse(fam.itens || '[]');
        let totalFam = 0;
        codigosFam.forEach(cod => {
          const codNormalizado = String(parseInt(cod));
          totalFam += mapaEstoque[codNormalizado] || 0;
        });
        estoquePorFamilia[fam.id] = totalFam;
      });
    }

    const { data: scraping } = await supabase.from('scraping_produtos').select('codigo, subgrupo');
    if (scraping && itens) {
      scraping.forEach(s => {
        const codNormalizado = String(parseInt(s.codigo));
        const estoqueItem = mapaEstoque[codNormalizado] || 0;
        const ordemItem = mapaOrdem[codNormalizado] ?? 999999;
        
        if (s.subgrupo) {
          if (!estoquePorSubgrupo[s.subgrupo]) estoquePorSubgrupo[s.subgrupo] = 0;
          estoquePorSubgrupo[s.subgrupo] += estoqueItem;

          // 👇 menor ordem_excel de cada subgrupo
          if (ordemPorSubgrupo[s.subgrupo] === undefined || ordemItem < ordemPorSubgrupo[s.subgrupo]) {
            ordemPorSubgrupo[s.subgrupo] = ordemItem;
          }
        }
      });
    }

    res.json({ 
      ok: true, 
      estoquePorSub: estoquePorSubgrupo, 
      estoquePorFamilia,
      ordemPorSubgrupo // 👈 o admin usa isso
    });
  } catch (e) { 
    console.error("Erro estoque-subgrupos:", e);
    res.status(500).json({ ok: false, erro: e.message }); 
  }
});

// ==========================================
// CATÁLOGO (item + scraping)
// ==========================================
async function carregarCatalogoPublico() {
    return cacheConsultas.obter('publico:catalogo', 300000, async () => {
    let todosItensSis = [];
    let de = 0;
    const tamanhoPagina = 1000;
    let temMais = true;

    while (temMais) {
      const { data, error } = await supabase.from('itens_sistema').select('*').range(de, de + tamanhoPagina - 1);
      if (error) throw error;
      if (data && data.length > 0) { todosItensSis.push(...data); de += tamanhoPagina; }
      else { temMais = false; }
    }

    let todosItensScr = [];
    de = 0;
    temMais = true;

    while (temMais) {
      const { data, error } = await supabase.from('scraping_produtos').select('*').range(de, de + tamanhoPagina - 1);
      if (error) throw error;
      if (data && data.length > 0) { todosItensScr.push(...data); de += tamanhoPagina; }
      else { temMais = false; }
    }

    const norm = c => String(c ?? '').trim().replace(/^0+/, '').toLowerCase();

    const mapaScr = {};
    todosItensScr.forEach(s => {
      const chave = norm(s.codigo);
      if (chave) mapaScr[chave] = s;
    });

    const {regras:multiplosVenda}=await carregarMultiplosVenda();
    const {textos:compatibilidades}=await carregarCompatibilidades();
    const linhas = todosItensSis.map(s => {
      const chaveSis = norm(s.codigo);
      const scr = mapaScr[chaveSis] || {};

      // 👇 ordem_excel: se for 0/vazio, joga pro fim (999999)
      const ordemExcel = (s.ordem_excel && Number(s.ordem_excel) > 0)
        ? Number(s.ordem_excel)
        : 999999;

      return {
        codigo: s.codigo,
        cod_barras: s.cod_barras,
        multiplo_venda: multiplosVenda.get(codigoMultiploVenda(s.codigo))??null,
        compatibilidade: compatibilidades.get(codigoMultiploVenda(s.codigo))??'',
        descricao_sistema: s.descricao,
        estoque: s.estoque,
        preco_venda: s.preco_venda,
        ordem_excel: ordemExcel,
        ordem_scraping: scr.ordem_excel ?? 0,
        subgrupo_scraping: scr.subgrupo || s.subgrupo || scr.grupo || '',
        grupo_scraping: scr.grupo || '',
        marca: scr.marca || '',
        descricao_longa: scr.descricao_longa || '',
        imagem_url: scr.imagem_url || '',
        url_origem: scr.url_origem || '',
        atributos_json: scr.atributos_json || '{}',
        is_chegou: Boolean(s.is_chegou),
        lancamento_em: s.lancamento_em || null,
        chegou_em: s.chegou_em || null,
        is_lancamento: Boolean(s.is_lancamento) // 👈 ADICIONADO AQUI!
      };
    });

    return { ok: true, total: linhas.length, itens: linhas };
    });
}
app.get('/api/oportunidade/cruiser', async (_req,res) => {
  try {
    const catalogo=await carregarCatalogoPublico();
    const produto=catalogo.itens.find(p=>String(p.codigo).trim().replace(/^0+(?=\d)/,'')==='8586');
    if(!produto)return res.status(404).json({ok:false,erro:'Produto indisponível nesta tabela. Consulte seu vendedor.'});
    res.set('Cache-Control','no-store').json({ok:true,produto});
  }catch{res.status(503).json({ok:false,erro:'Não foi possível consultar a disponibilidade. Tente novamente.'});}
});
app.get('/api/catalogo', async (_req, res) => {
  try {
    const resposta=await carregarCatalogoPublico();
    res.json(resposta);
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

app.put('/api/familias/:id/ordem', async (req, res) => {
  try {
    const { id } = req.params;
    const ordem = req.body?.ordem;
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(ordem) || ordem < 1) {
      return res.status(400).json({ ok: false, erro: 'Informe uma família válida e uma posição inteira a partir de 1.' });
    }
    const { data, error } = await supabase.from('catalogo_familias')
      .update({ ordem }).eq('id', id).select('id,ordem');
    if (error) throw error;
    if (!data?.length) return res.status(404).json({ ok: false, erro: 'Família não encontrada.' });
    return res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// CLIENTES (importar)
// ==========================================
app.post('/api/importar/clientes', upload.single('arquivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, erro: 'Nenhum arquivo enviado.' });
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellText: true, cellNF: true });
    const preparados = prepararClientes(wb);
    if (req.query.simular === '1') return res.json({ ok: true, simulacao: true, ...preparados.resumo });
    if (!preparados.aceitos.length) return res.status(400).json({ ok: false,
      erro: 'Nenhum cliente com codigo e CNPJ valido para importar.', ...preparados.resumo });
    res.json(await importarClientesProtegidos(supabase, preparados));
  } catch {
    res.status(500).json({ ok: false, erro: 'Nao foi possivel concluir a importacao de clientes. Confira o arquivo e tente novamente.' });
  }
});

app.post('/api/admin/produtos/lancamento', async (req, res) => {
  try {
    const { codigo, is_lancamento, is_chegou } = req.body || {};
    if (!codigo || (typeof is_lancamento !== 'boolean' && typeof is_chegou !== 'boolean')) return res.status(400).json({ ok:false, erro:'Informe código e marcação.' });
    const alteracoes = {};
    if (typeof is_lancamento === 'boolean') {
      alteracoes.is_lancamento = is_lancamento;
      alteracoes.lancamento_em = is_lancamento ? new Date().toISOString() : null;
    }
    if (typeof is_chegou === 'boolean') {
      alteracoes.is_chegou = is_chegou;
      alteracoes.chegou_em = is_chegou ? new Date().toISOString() : null;
    }
    const { data, error } = await supabase.from('itens_sistema').update(alteracoes).eq('codigo',codigo).select('codigo').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ok:false,erro:'Produto não encontrado.'});
    res.json({ok:true});
  } catch(e) {res.status(500).json({ok:false,erro:e.message});}
});

// ==========================================
// FAMÍLIAS
// ==========================================
app.get('/api/familias', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const familias = await cacheConsultas.obter('publico:familias', 60000, async () => {
      const { data, error } = await supabase.from('catalogo_familias').select('*').order('id', { ascending: false });
      if (error) throw error;
      return (data || []).map(f => ({
      ...f, 
      itens: JSON.parse(f.subgrupos || '[]'), 
      subdivisoes: JSON.parse(f.subdivisoes || '[]'),
      ordem_customizada: JSON.parse(f.ordem_customizada || '[]') // 👈 NOVO
    }));
    });
    res.json({ ok: true, familias });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

app.post('/api/familias', async (req, res) => {
  try {
    const { nome, itens, subdivisoes, ordem_customizada } = req.body;
    const { data, error } = await supabase.from('catalogo_familias').insert({
      nome, 
      subgrupos: JSON.stringify(itens), 
      subdivisoes: JSON.stringify(subdivisoes || []),
      ordem_customizada: JSON.stringify(ordem_customizada || []) // 👈 NOVO
    }).select();
    if (error) throw error;
    res.json({ ok: true, id: data[0].id });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

app.put('/api/familias/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { nome, itens, subgrupos, subdivisoes, ordem_customizada, ordem } = req.body;
    
    // Pega a lista enviada
    let listaSubgrupos = subgrupos || itens || [];
    
    // Se por acaso já vier como String JSON, faz parse antes para não sanitizar 2x
    if (typeof listaSubgrupos === 'string') {
      try { listaSubgrupos = JSON.parse(listaSubgrupos); } catch(e) {}
    }

    let listaSubs = subdivisoes || [];
    if (typeof listaSubs === 'string') {
      try { listaSubs = JSON.parse(listaSubs); } catch(e) {}
    }

    let listaOrdemCust = ordem_customizada || [];
    if (typeof listaOrdemCust === 'string') {
      try { listaOrdemCust = JSON.parse(listaOrdemCust); } catch(e) {}
    }

    const payload = {
      nome, 
      subgrupos: listaSubgrupos, // 👈 Envia o array direto (sem JSON.stringify duplo)
      subdivisoes: listaSubs,
      ordem_customizada: listaOrdemCust
    };

    if (ordem !== undefined && ordem !== null) {
      payload.ordem = Number(ordem);
    }

    const { error } = await supabase
      .from('catalogo_familias')
      .update(payload)
      .eq('id', id);

    if (error) return res.status(400).json({ ok: false, erro: error.message });

    res.json({ ok: true });
  } catch (e) { 
    res.status(500).json({ ok: false, erro: e.message }); 
  }
});

// ==========================================
// OFERTAS
// ==========================================

// 1. Listar todas as ofertas ativas
app.get('/api/ofertas', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('ofertas')
      .select('*');
    if (error) throw error;
    res.json({ ok: true, ofertas: data || [] });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// 2. Adicionar ou atualizar uma oferta
app.post('/api/ofertas', async (req, res) => {
  try {
    const { codigo, desconto_porcentagem } = req.body;
    if (!codigo || !desconto_porcentagem) {
      return res.status(400).json({ ok: false, erro: 'Código e porcentagem são obrigatórios.' });
    }

    const { error } = await supabase
      .from('ofertas')
      .upsert({ codigo, desconto_porcentagem: Number(desconto_porcentagem) }, { onConflict: 'codigo' });

    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// 3. Remover produto das ofertas
app.delete('/api/ofertas/:codigo', async (req, res) => {
  try {
    const { codigo } = req.params;
    const { error } = await supabase
      .from('ofertas')
      .delete()
      .eq('codigo', codigo);

    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// CLIENTES (listar)
// ==========================================
app.get('/api/clientes', async (req, res) => {
  try {
    const { busca, pagina = 1, limite = 50 } = req.query;
    const offset = (pagina - 1) * limite;
    
    let query = supabase.from('clientes').select('*', { count: 'exact' });
    if (busca) query = query.or(`cnpj.ilike.%${busca}%,nome_fantasia.ilike.%${busca}%,razao_social.ilike.%${busca}%`);
    
    const { data, count, error } = await query.order('nome_fantasia', { ascending: true }).range(offset, offset + limite - 1);
    if (error) throw error;

    res.json({ ok: true, total: count || 0, pagina: Number(pagina), totalPaginas: Math.ceil((count || 0) / limite), clientes: data });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

// ==========================================
// ACRÉSCIMOS
// ==========================================
app.get('/api/acrescimos/grupos', async (req, res) => {
  try {
    const { data: grupos, error } = await supabase.from('grupos_acrescimo').select('*').order('nome');
    if (error) throw error;
    for (let g of grupos) {
      const { count } = await supabase.from('uf_acrescimo').select('*', { count: 'exact', head: true }).eq('grupo_id', g.id);
      g.total_ufs = count || 0;
    }
    res.json({ ok: true, grupos });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

app.post('/api/acrescimos/grupos', async (req, res) => {
  try {
    const { id, nome, acrescimo } = req.body;
    if (id) {
      await supabase.from('grupos_acrescimo').update({ nome, acrescimo }).eq('id', id);
    } else {
      await supabase.from('grupos_acrescimo').insert({ nome, acrescimo, ordem: 0 });
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

app.get('/api/acrescimos/ufs', async (req, res) => {
  try {
    const { data } = await supabase.from('uf_acrescimo').select('*');
    res.json({ ok: true, ufs: data });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

app.post('/api/acrescimos/uf', async (req, res) => {
  try {
    const { uf, grupo_id } = req.body;
    if (!grupo_id) {
      await supabase.from('uf_acrescimo').delete().eq('uf', uf);
    } else {
      await supabase.from('uf_acrescimo').upsert({ uf, grupo_id }, { onConflict: 'uf' });
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

// ==========================================
// LOGIN DO CLIENTE
// ==========================================
app.get('/api/login/:cnpj', async (req, res) => {
  const { cnpj } = req.params;

  try {
    // 1. Busca cliente
    const { data: cliente, error: errCli } = await supabase
      .from('clientes')
      .select('*')
      .eq('cnpj', cnpj)
      .single();

    if (errCli || !cliente) return res.status(404).json({ ok: false, erro: "CNPJ não encontrado." });

    // 2. Busca o vendedor vinculado ao representante do cliente
    let vendedorInfo = null;
    if (cliente.codigo_representante) {
      const { data: vendedor } = await supabase
        .from('vendedores')
        .select('nome, whatsapp')
        .eq('codigo_representante', cliente.codigo_representante)
        .single();

      if (vendedor) vendedorInfo = vendedor;
    }

    // 3. BUSCA A REGRA DE ACRÉSCIMO BASEADA NA UF DO CLIENTE
    let acrescimoFinal = 0; // Padrão se não achar grupo
    
    if (cliente.uf) {
      // Procura qual grupo está atrelado à UF do cliente (ex: SP, PR, etc)
      // 👇 CORRIGIDO: Nome da tabela igual ao do Admin (uf_acrescimo) e maybeSingle()
      const { data: ufConfig, error: errUf } = await supabase
        .from('uf_acrescimo') 
        .select('grupo_id')
        .eq('uf', cliente.uf.toUpperCase())
        .maybeSingle(); 

      // Se achou o grupo da UF, busca a porcentagem desse grupo
      if (ufConfig && ufConfig.grupo_id) {
        const { data: grupoInfo } = await supabase
          .from('grupos_acrescimo')
          .select('acrescimo')
          .eq('id', ufConfig.grupo_id)
          .maybeSingle();

        if (grupoInfo && grupoInfo.acrescimo) {
          acrescimoFinal = Number(grupoInfo.acrescimo);
        }
      }
    }

    // Retorna a regra de acréscimo + dados do cliente e do vendedor
    res.json({
      ok: true,
      cliente: {
        cnpj: cliente.cnpj,
        nome: cliente.nome_fantasia || cliente.razao_social,
        uf: cliente.uf,
        representante: cliente.codigo_representante,
        vendedor: vendedorInfo
      },
      regra_acrescimo: { porcentagem: acrescimoFinal } // <-- Agora vai com o valor correto!
    });

  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// ROTA: AUDITORIA DE PRODUTOS (SEM SCRAPING)
// ==========================================
app.delete('/api/admin/auditoria-produtos/:codigo', async (req, res) => {
  try {
    const codigo = String(req.params.codigo || '').trim();
    if (!codigo || req.body?.confirmar !== codigo) {
      return res.status(400).json({ ok: false, erro: 'Confirme o código do produto para excluir.' });
    }
    // Exclui somente o cadastro comercial indicado; não apaga pedidos nem histórico.
    const { data, error } = await supabase.from('itens_sistema').delete()
      .eq('codigo', codigo).select('codigo');
    if (error) throw error;
    if (!data?.length) return res.status(404).json({ ok: false, erro: 'Produto não encontrado.' });
    res.json({ ok: true, codigo });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

app.get('/api/admin/auditoria-scraping', async (req, res) => {
  try {
    // 1. Puxa todos os produtos com estoque > 0
    let itensSistema = [];
    let de = 0;
    let temMais = true;
    while (temMais) {
      const { data, error } = await supabase
        .from('itens_sistema')
        .select('codigo, descricao, estoque, preco_venda')
        .gt('estoque', 0)
        .range(de, de + 999);
      if (error) throw error;
      if (data && data.length > 0) { itensSistema.push(...data); de += 1000; } 
      else { temMais = false; }
    }

    // 2. Puxa todos os códigos do scraping
    let itensScraping = [];
    de = 0;
    temMais = true;
    while (temMais) {
      const { data, error } = await supabase
        .from('scraping_produtos')
        .select('codigo')
        .range(de, de + 999);
      if (error) throw error;
      if (data && data.length > 0) { itensScraping.push(...data); de += 1000; } 
      else { temMais = false; }
    }

    // 3. Normaliza os códigos para comparação (ex: "0123" vira "123")
    const normalizar = (c) => String(c ?? '').trim().replace(/^0+/, '').toLowerCase();
    
    // Cria uma "lista negra" com todos os códigos que existem no scraping
    const codigosScrapingSet = new Set(itensScraping.map(s => normalizar(s.codigo)));
    // Componentes de agrupados já estão organizados, mesmo sem scraping próprio.
    const codigosAgrupados = new Set();
    for (let inicio = 0; ; inicio += 200) {
      const { data, error } = await supabase.from('produtos_agrupados').select('componentes')
        .order('id', { ascending: true }).range(inicio, inicio + 199);
      if (error) {
        if (['42P01', 'PGRST205'].includes(error.code)) break;
        throw error;
      }
      (data || []).forEach(p => (p.componentes || []).forEach(c => codigosAgrupados.add(normalizar(c.codigo))));
      if (!data || data.length < 200) break;
    }

    // 4. Separa o que deu match e o que não deu
    let comMatch = 0;
    let semMatch = [];

    itensSistema.forEach(item => {
      const codNorm = normalizar(item.codigo);
      if (codigosScrapingSet.has(codNorm) || codigosAgrupados.has(codNorm)) {
        comMatch++;
      } else {
        // Adiciona na lista de "órfãos"
        semMatch.push({
          codigo: item.codigo,
          descricao: item.descricao,
          estoque: item.estoque,
          preco: item.preco_venda
        });
      }
    });

    // 5. Retorna o relatório completo
    res.json({
      ok: true,
      total_estoque: itensSistema.length,
      com_match: comMatch,
      sem_match_qtd: semMatch.length,
      produtos_sem_match: semMatch.sort((a, b) => a.descricao.localeCompare(b.descricao))
    });

  } catch (e) {
    console.error("Erro na auditoria:", e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// POST: Criar / Atualizar Oferta por Grupo/Família
// POST: Criar / Atualizar Oferta por Subgrupo/Família
// POST: Criar / Atualizar Oferta por Subgrupo/Família
app.post('/api/ofertas/grupo', async (req, res) => {
  const { grupo, desconto_porcentagem, data_fim } = req.body;

  if (!grupo || !desconto_porcentagem) {
    return res.status(400).json({ ok: false, erro: "Informe o grupo e a porcentagem de desconto." });
  }

  try {
    // 1. Busca todos os produtos do subgrupo informado
    const { data: produtos, error: errProd } = await supabase
      .from('scraping_produtos')
      .select('codigo')
      .eq('subgrupo', grupo);

    if (errProd) throw errProd;

    if (!produtos || produtos.length === 0) {
      return res.status(404).json({ ok: false, erro: "Nenhum produto encontrado para este grupo." });
    }

    // 2. Prepara os registros para salvar na tabela 'ofertas'
    const registrosOferta = produtos.map(p => ({
      codigo: String(p.codigo).trim(),
      desconto_porcentagem: parseFloat(desconto_porcentagem),
      data_fim: data_fim || null
    }));

    // 3. Insere / atualiza os descontos
    const { error: errOferta } = await supabase
      .from('ofertas')
      .upsert(registrosOferta, { onConflict: 'codigo' });

    if (errOferta) throw errOferta;

    res.json({ 
      ok: true, 
      mensagem: `Desconto de ${desconto_porcentagem}% aplicado com sucesso a ${produtos.length} produto(s) do grupo "${grupo}"!` 
    });

  } catch (e) {
    console.error("Erro ao aplicar oferta por grupo:", e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// GET: Buscar todas as ofertas ativas com os dados do produto
app.get('/api/ofertas/detalhadas', async (req, res) => {
  try {
    const { data: ofertas, error: errOf } = await supabase.from('ofertas').select('*');
    if (errOf) throw errOf;

    const { data: produtos, error: errProd } = await supabase.from('scraping_produtos').select('*');
    if (errProd) throw errProd;

    // Cruza ofertas com dados dos produtos
    const lista = ofertas.map(o => {
      const prod = produtos.find(p => String(p.codigo) === String(o.codigo));
      return {
        ...o,
        subgrupo: prod?.subgrupo || prod?.subgrupo_scraping || 'Geral',
        descricao: prod?.descricao_longa || prod?.descricao_sistema || '',
        preco_venda: prod?.preco_venda || 0,
        imagem_url: prod?.imagem_url || ''
      };
    });

    res.json({ ok: true, ofertas: lista });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

async function carregarGruposOfertasAdmin(){
  const ofertas=[];
  for(let inicio=0;;inicio+=1000){
    const {data,error}=await supabase.from('ofertas').select('*').order('codigo').range(inicio,inicio+999);
    if(error)throw error;ofertas.push(...(data||[]));if(!data||data.length<1000)break;
    if(ofertas.length>=20000)throw new Error('Quantidade de ofertas acima do limite de conferência.');
  }
  const codigos=[...new Set(ofertas.map(o=>String(o.codigo)))],produtos=new Map();
  for(let i=0;i<codigos.length;i+=200){const {data,error}=await supabase.from('scraping_produtos').select('codigo, subgrupo').in('codigo',codigos.slice(i,i+200));if(error)throw error;for(const p of data||[])produtos.set(String(p.codigo),p);}
  const grupos=new Map();for(const o of ofertas){const grupo=produtos.get(String(o.codigo))?.subgrupo||'Individual',chave=JSON.stringify([grupo,Number(o.desconto_porcentagem)]);if(!grupos.has(chave))grupos.set(chave,{grupo,desconto:Number(o.desconto_porcentagem),data_fim:o.data_fim,total_itens:0,codigos:[]});const g=grupos.get(chave);g.total_itens++;g.codigos.push(String(o.codigo));}
  return [...grupos.values()];
}
// 1. GET: Retorna as ofertas agrupadas por Grupo/Subgrupo
app.get('/api/admin/ofertas-agrupadas', async (req, res) => {
  try {
    res.set('Cache-Control','no-store').json({ ok: true, ofertas_agrupadas: await carregarGruposOfertasAdmin() });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// 2. DELETE: Remove todas as ofertas pertencentes a um determinado Grupo/Subgrupo
// ROTA PARA REMOVER OFERTAS POR GRUPO / FAMÍLIA OU INDIVIDUAL
// ROTA PARA REMOVER OFERTAS POR GRUPO / FAMÍLIA / DESCONTO
// ROTA PARA REMOVER OFERTAS POR GRUPO / INDIVIDUAL
app.delete('/api/ofertas/grupo/:nomeGrupo', async (req, res) => {
  let removidos=0;
  try {
    const { nomeGrupo } = req.params;
    const { desconto } = req.query;
    // O Express já decodificou o nome. Não existe dependência de coluna grupo em ofertas.
    if(desconto==null||String(desconto).trim()===''||!Number.isFinite(Number(desconto))||Number(desconto)<=0||Number(desconto)>100)return res.status(400).json({ok:false,erro:'Atualize o admin e selecione a faixa de desconto que deseja remover.'});
    const grupo=(await carregarGruposOfertasAdmin()).find(g=>g.grupo===nomeGrupo&&g.desconto===Number(desconto));
    if(!grupo)return res.json({ok:true,removidos:0,mensagem:'Esta faixa não contém mais ofertas. Atualize a lista.'});
    const exibidos=req.body?.codigos;
    if(!Array.isArray(exibidos)||!exibidos.length||exibidos.length>20000)return res.status(400).json({ok:false,erro:'Atualize a lista de ofertas antes de remover.'});
    const permitidos=new Set(grupo.codigos),codigos=[...new Set(exibidos.map(String))];
    if(codigos.some(c=>!permitidos.has(c)))return res.status(409).json({ok:false,erro:'As ofertas mudaram desde a abertura da tela. Atualize a lista antes de remover.'});
    for(let i=0;i<codigos.length;i+=200){const {data,error}=await supabase.from('ofertas').delete().in('codigo',codigos.slice(i,i+200)).eq('desconto_porcentagem',Number(desconto)).select('codigo');if(error)throw error;removidos+=(data||[]).length;}
    res.json({ ok: true,removidos,mensagem:`${removidos} oferta(s) removida(s).` });
  } catch (e) {
    console.error("ERRO AO DELETAR OFERTAS:", e.message);
    res.status(500).json({ ok: false,removidos,erro:removidos?`${removidos} ofertas já foram removidas. Atualize a lista antes de tentar as restantes. ${e.message}`:e.message });
  }finally{cacheConsultas.invalidarPrefixo('precos:');cacheConsultas.invalidarPrefixo('publico:');}
});
// POST: Importar Ofertas em Lote via Excel
app.post('/api/ofertas/lote', async (req, res) => {
  const { ofertas } = req.body;

  if (!Array.isArray(ofertas) || !ofertas.length) {
    return res.status(400).json({ ok: false, erro: "Nenhuma oferta enviada para importação." });
  }

  try {
    const registros = ofertas.map(o => ({
      codigo: String(o.codigo).trim(),
      desconto_porcentagem: parseFloat(o.desc) || 0
    })).filter(o => o.codigo && o.desconto_porcentagem > 0);

    const { error } = await supabase
      .from('ofertas')
      .upsert(registros, { onConflict: 'codigo' });

    if (error) throw error;

    res.json({ ok: true, mensagem: `${registros.length} ofertas importadas com sucesso!` });
  } catch (e) {
    console.error("Erro ao importar lote de ofertas:", e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// VENDEDORES
// ==========================================
app.get('/api/vendedores', async (req, res) => {
  try {
    const { data: vendedores, error } = await supabase.from('vendedores').select('*').order('nome');
    if (error) throw error;
    for (let v of vendedores) {
      const { data: acesso } = await supabase.from('vendedores_acesso').select('senha').eq('vendedor_id', v.id).single();
      v.senha = acesso ? acesso.senha : null;
      v.vendedor_id = v.id;
    }
    res.json({ ok: true, vendedores });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

// POST: Criar Vendedor (Salva dados em 'vendedores' e a senha em 'vendedores_acesso')
// POST: Criar Vendedor
// POST: Criar Vendedor
app.post('/api/vendedores', async (req, res) => {
  const { nome, codigo_representante, senha, whatsapp } = req.body;

  // Limpa o WhatsApp mantendo apenas números
  const whatsappLimpo = whatsapp ? whatsapp.replace(/\D/g, '') : null;

  try {
    // 1. Insere na tabela 'vendedores' pegando o 'id' retornado
    const { data: vendedor, error: errVendedor } = await supabase
      .from('vendedores')
      .insert([{ 
        nome, 
        codigo_representante, 
        whatsapp: whatsappLimpo,
        ativo: 1 
      }])
      .select('id')
      .single();

    if (errVendedor) throw errVendedor;

    // 2. Grava a senha em 'vendedores_acesso' relacionando com 'vendedor_id'
    if (senha && vendedor?.id) {
      const { error: errAcesso } = await supabase
        .from('vendedores_acesso')
        .upsert({ vendedor_id: vendedor.id, senha }, { onConflict: 'vendedor_id' });

      if (errAcesso) throw errAcesso;
    }

    res.json({ ok: true, mensagem: "Vendedor cadastrado com sucesso!" });
  } catch (e) {
    console.error("Erro ao cadastrar vendedor:", e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// GET: Listar Vendedores (Removida a referência inválida a 'vendedores.vendedor_id')
app.get('/api/vendedores', async (req, res) => {
  try {
    const { data: vendedores, error } = await supabase
      .from('vendedores')
      .select(`
        id,
        nome,
        codigo_representante,
        ativo,
        whatsapp,
        vendedores_acesso ( senha )
      `);

    if (error) throw error;

    // Mapeia 'id' da tabela para 'vendedor_id' esperado pelo frontend
    const listaFormatada = vendedores.map(v => {
      const senhaEncontrada = Array.isArray(v.vendedores_acesso) && v.vendedores_acesso.length > 0 
        ? v.vendedores_acesso[0].senha 
        : (v.vendedores_acesso?.senha || null);

      return {
        vendedor_id: v.id,
        nome: v.nome,
        codigo_representante: v.codigo_representante,
        ativo: v.ativo,
        whatsapp: v.whatsapp,
        senha: senhaEncontrada
      };
    });

    res.json({ ok: true, vendedores: listaFormatada });
  } catch (e) {
    console.error("Erro ao listar vendedores:", e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});
app.post('/api/vendedores/senha', async (req, res) => {
  try {
    const { vendedor_id, senha } = req.body;
    await supabase.from('vendedores_acesso').upsert({ vendedor_id, senha }, { onConflict: 'vendedor_id' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

app.post('/api/vendedor/login', async (req, res) => {
  try {
    const { codigo, senha } = req.body;
    const { data: vendedor, error: errV } = await supabase.from('vendedores').select('*').eq('codigo_representante', codigo).eq('ativo', 1).single();
    if (errV || !vendedor) return res.status(401).json({ ok: false, erro: 'Código ou senha inválidos.' });

    const { data: acesso } = await supabase.from('vendedores_acesso').select('senha').eq('vendedor_id', vendedor.id).single();
    if (!acesso || acesso.senha !== senha) {
      return res.status(401).json({ ok: false, erro: 'Código ou senha inválidos.' });
    }
    res.json({ ok: true, vendedor: { id: vendedor.id, nome: vendedor.nome, codigo: vendedor.codigo_representante } });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

app.get('/api/vendedor/:codigo/clientes', async (req, res) => {
  try {
    const { data } = await supabase.from('clientes').select('*').eq('codigo_representante', req.params.codigo).order('nome_fantasia');
    res.json({ ok: true, clientes: data });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

app.put('/api/vendedor/cliente/:cnpj/acesso', async (req, res) => {
  try {
    const { cnpj } = req.params;
    const { liberado } = req.body;
    await supabase.from('clientes').update({ acesso_liberado: liberado ? 1 : 0 }).eq('cnpj', cnpj);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

// ==========================================
// PEDIDOS
// ==========================================


// Diagnóstico apenas: não consulta nem altera dados e não interfere na resposta.
function iniciarMonitoramentoPedido(req, operacao) {
  const monitor = { etapa:'recebido', pedido_id:req.params?.id ?? req.body?.id ?? null };
  try {
    const cliente=String(req.body?.cnpj_cliente || '').replace(/\D/g,'');
    let pagina='nao_informada';
    try { pagina=new URL(req.get('referer') || '').pathname; } catch {}
    const contexto={ requisicao:monitorPedidosUUID(), operacao,
      id_recebido:monitor.pedido_id,
      cliente_ref:cliente ? monitorPedidosHash('sha256').update(cliente).digest('hex').slice(0,16) : null,
      quantidade_itens:Array.isArray(req.body?.itens) ? req.body.itens.length : null,
      status_solicitado:req.body?.status || (operacao==='autosave'?'RASCUNHO':null),
      pagina_informada:pagina, dispositivo:identificarDispositivo(req.get('user-agent'),req.body?.touch_points) };
    const inicio=Date.now();
    monitor.registrar=(evento,extra={})=>{
      try { console.log('[PEDIDO_MONITOR]',JSON.stringify({...contexto,evento,etapa:monitor.etapa,
        pedido_id:monitor.pedido_id,duracao_ms:Date.now()-inicio,...extra})); } catch {}
    };
    monitor.registrar('inicio');
  } catch {}
  if (!monitor.registrar) monitor.registrar=()=>{};
  return monitor;
}

function erroGravacaoPedidoSeguro(e){
  if(['PGRST202','42883','42703'].includes(e?.code))return 'Execute sql/rascunhos-gravacao-segura.sql no Supabase antes de publicar esta versão. Nenhum salvamento inseguro foi executado.';
  return String(e?.message||'Falha de comunicação.').slice(0,300);
}
async function gravarPedidoSeguro(req,res,operacao){
  const monitor=iniciarMonitoramentoPedido(req,operacao);
  try{
    const b=req.body||{},status=operacao==='autosave'?'RASCUNHO':(b.status||'ENVIADO');
    if(!/^\d{14}$/.test(String(b.cnpj_cliente||''))||!Array.isArray(b.itens)||b.itens.length>2000||!['RASCUNHO','ENVIADO'].includes(status))return res.status(400).json({ok:false,erro:'Dados do pedido inválidos.'});
    if(b.itens.some(i=>!i||!String(i.codigo||'').trim()||!Number.isSafeInteger(Number(i.qtd))||Number(i.qtd)<=0||!Number.isFinite(Number(i.precoBase))||!Number.isFinite(Number(i.precoFinal))||Number(i.precoBase)<0||Number(i.precoFinal)<0))return res.status(400).json({ok:false,erro:'Um item do pedido tem quantidade ou preço inválido. Seu carrinho foi mantido.'});
    // Telas já abertas continuam salvando atomicamente durante a publicação.
    // A proteção por revisão e a cópia local passam a valer quando carregam o HTML novo.
    const legado=b.gravacao_cliente==null;
    if(!legado&&(typeof b.gravacao_cliente!=='string'||b.gravacao_cliente.length<10||b.gravacao_cliente.length>150))return res.status(400).json({ok:false,erro:'Identificação de gravação inválida. Seu carrinho foi mantido.'});
    if(b.revisao_rascunho!=null&&(!Number.isSafeInteger(b.revisao_rascunho)||b.revisao_rascunho<0))return res.status(400).json({ok:false,erro:'Versão do rascunho inválida.'});
    const composicao=composicaoPedido(b);
    monitor.etapa='transacao_pedido';
    const {data,error}=await supabase.rpc('tabela_gravar_rascunho_seguro',{p_dados:{...composicao,acao:'salvar',id:b.id||null,cnpj_cliente:b.cnpj_cliente,codigo_representante:b.codigo_representante,status,itens:b.itens,revisao_rascunho:b.revisao_rascunho??null,gravacao_cliente:legado?monitorPedidosUUID():b.gravacao_cliente,legado,recuperar_removido:operacao==='salvar'}});
    if(error)throw error;
    if(!data?.ok)return res.status(409).json(data||{ok:false,erro:'Gravação não confirmada. Seu carrinho foi mantido.'});
    monitor.pedido_id=data.id;monitor.registrar('concluido');
    return res.json({...data,precos:req.precosAtualizados});
  }catch(e){
    monitor.registrar('erro',{codigo_erro:e?.code||null});
    return res.status(503).json({ok:false,erro:'Não foi possível confirmar o salvamento. '+erroGravacaoPedidoSeguro(e)});
  }
}
// DELETAR RASCUNHO/PEDIDO
// Descarte no retorno do cliente: aceite somente rascunhos do cliente informado.
app.delete('/api/cliente/:cnpj/rascunhos/:id', async (req, res) => {
  return executarPedidoCliente(req.params.cnpj,async()=>{
    if(req.body?.confirmacao_dupla!==true)return res.status(400).json({ok:false,erro:'Confirme duas vezes a exclusão do rascunho.'});
    try{
      const {data,error}=await supabase.rpc('tabela_gravar_rascunho_seguro',{p_dados:{acao:'excluir',id:req.params.id,cnpj_cliente:req.params.cnpj,revisao_rascunho:req.body.revisao_rascunho,confirmacao_dupla:true}});
      if(error)throw error;
      return res.status(data?.ok?200:409).json(data||{ok:false,erro:'Exclusão não confirmada. Rascunho preservado.'});
    }catch(e){return res.status(503).json({ok:false,erro:'Não foi possível excluir o rascunho com segurança. '+erroGravacaoPedidoSeguro(e)});}
  });
});
app.delete('/api/pedidos/:id', async (req, res) => {
  const monitor = iniciarMonitoramentoPedido(req, 'exclusao');
  try {
    const { id } = req.params;

    // Remove primeiro os itens por conta da integridade/referência
    monitor.etapa='excluir_itens';
    await supabase.from('pedidos02_itens').delete().eq('pedido_id', id);
    
    // Remove o cabeçalho do pedido
    monitor.etapa='excluir_cabecalho';
    const { error } = await supabase.from('pedidos02').delete().eq('id', id);
    if (error) throw error;

    monitor.registrar('concluido');
    res.json({ ok: true, mensagem: 'Rascunho excluído com sucesso!' });
  } catch (e) {
    monitor.registrar('erro', { codigo_erro:e?.code || null, mensagem:String(e?.message || 'Erro').slice(0,400) });
    res.status(500).json({ ok: false, erro: e.message });
  }
});

app.patch('/api/vendedor/:codigo/pedidos/:id/finalizacao', async (req, res) => {
  try {
    const { finalizado, senha } = req.body || {};
    if (typeof finalizado !== 'boolean' || !/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ ok: false, erro: 'Pedido ou marcação inválida.' });
    }
    const { data: vendedor, error: erroVendedor } = await supabase.from('vendedores')
      .select('id').eq('codigo_representante', req.params.codigo).eq('ativo', 1).single();
    if (erroVendedor || !vendedor) return res.status(401).json({ ok: false, erro: 'Acesso inválido.' });
    const { data: acesso, error: erroAcesso } = await supabase.from('vendedores_acesso')
      .select('senha').eq('vendedor_id', vendedor.id).single();
    if (erroAcesso || !acesso || typeof senha !== 'string' || !senha || acesso.senha !== senha) {
      return res.status(401).json({ ok: false, erro: 'Acesso inválido. Entre novamente.' });
    }
    const { data: pedido, error: erroPedido } = await supabase.from('pedidos02')
      .select('id,status').eq('id', req.params.id).eq('codigo_representante', req.params.codigo).maybeSingle();
    if (erroPedido) throw erroPedido;
    if (!pedido) return res.status(404).json({ ok: false, erro: 'Pedido não encontrado para este vendedor.' });
    if (String(pedido.status || '').toUpperCase() === 'RASCUNHO') {
      return res.status(400).json({ ok: false, erro: 'Rascunhos ainda não podem ser finalizados.' });
    }
    const { data, error } = await supabase.from('pedidos02').update({
      finalizado_vendedor: finalizado,
      finalizado_vendedor_em: finalizado ? new Date().toISOString() : null
    }).eq('id', req.params.id).eq('codigo_representante', req.params.codigo)
      .eq('status', pedido.status).select('id,finalizado_vendedor,finalizado_vendedor_em').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ ok: false, erro: 'O pedido mudou. Atualize a lista e tente novamente.' });
    res.json({ ok: true, pedido: data });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});



// 1. Rota para o cliente registrar a ação (Chamada silenciosa do index.html)
app.post('/api/log-acao', async (req, res) => {
  try {
    const { cnpj, codigo, descricao, acao, qtd_anterior } = req.body;
    
    await supabase.from('log_acoes_cliente').insert({
      cnpj_cliente: String(cnpj).replace(/\D/g, ''),
      codigo_produto: String(codigo),
      descricao_produto: descricao,
      acao: acao, // 'REMOVEU' ou 'DIMINUIU'
      quantidade_anterior: qtd_anterior
    });
    
    res.json({ ok: true });
  } catch (e) {
    // Retorna 200 mesmo se der erro, para não travar a tela do cliente
    res.json({ ok: false, erro: e.message }); 
  }
});

// 2. Rota para o vendedor buscar as ações do cliente
app.get('/api/vendedor/acoes/:cnpj', async (req, res) => {
  try {
    const { cnpj } = req.params;
    
    const { data, error } = await supabase
      .from('log_acoes_cliente')
      .select('*')
      .eq('cnpj_cliente', String(cnpj).replace(/\D/g, ''))
      .order('data_acao', { ascending: false })
      .limit(50);
      
    if (error) throw error;
    res.json({ ok: true, acoes: data || [] });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// VINCULAÇÃO MANUAL
app.post('/api/vincular', async (req, res) => {
  try {
    const { data: sisData, error: err1 } = await supabase.from('itens_sistema').select('codigo');
    const { data: scrData, error: err2 } = await supabase.from('scraping_produtos').select('codigo');

    if (err1 || err2) throw new Error((err1 || err2).message);

    const norm = c => String(c ?? '').trim().replace(/^0+/, '').toLowerCase();
    const scrCodigos = new Set((scrData || []).map(s => norm(s.codigo)));

    let cruzados = 0;
    if (sisData) {
      cruzados = sisData.filter(s => {
        const c = norm(s.codigo);
        return c !== '' && scrCodigos.has(c);
      }).length;
    }

    res.json({ ok: true, cruzados });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// OFERTAS (Com suporte a fotos extras)
// ==========================================

// Listar ofertas com dados do produto e fotos
app.get('/api/ofertas', async (req, res) => {
  try {
    const { data: ofertas, error: errOf } = await supabase
      .from('ofertas')
      .select('*');

    if (errOf) throw errOf;
    if (!ofertas || ofertas.length === 0) {
      return res.json({ ok: true, ofertas: [] });
    }

    // Busca detalhes dos produtos cadastrados como oferta
    const codigos = ofertas.map(o => o.codigo);
    
    const { data: itensSis } = await supabase
      .from('itens_sistema')
      .select('codigo, descricao, preco_venda, estoque')
      .in('codigo', codigos);

    const { data: itensScr } = await supabase
      .from('scraping_produtos')
      .select('codigo, subgrupo, marca, imagem_url, atributos_json')
      .in('codigo', codigos);

    const mapaSis = new Map((itensSis || []).map(i => [String(i.codigo), i]));
    const mapaScr = new Map((itensScr || []).map(i => [String(i.codigo), i]));

    const resultado = ofertas.map(of => {
      const sis = mapaSis.get(String(of.codigo)) || {};
      const scr = mapaScr.get(String(of.codigo)) || {};

      return {
        id: of.id,
        codigo: of.codigo,
        desconto_porcentagem: Number(of.desconto_porcentagem),
        imagem_oferta: of.imagem_oferta || scr.imagem_url || '', // Prioriza a imagem especial da oferta
        subgrupo: scr.subgrupo || sis.descricao || 'Produto em Oferta',
        marca: scr.marca || '',
        preco_base: Number(sis.preco_venda || 0),
        estoque: Number(sis.estoque || 0)
      };
    });

    res.json({ ok: true, ofertas: resultado });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// Cadastrar / Atualizar Oferta (Permite imagem_oferta personalizada)
app.post('/api/ofertas', async (req, res) => {
  try {
    const { codigo, desconto_porcentagem, imagem_oferta } = req.body;
    if (!codigo || !desconto_porcentagem) {
      return res.status(400).json({ ok: false, erro: 'Código e porcentagem são obrigatórios.' });
    }

    const payload = { 
      codigo, 
      desconto_porcentagem: Number(desconto_porcentagem) 
    };
    if (imagem_oferta) payload.imagem_oferta = imagem_oferta;

    const { error } = await supabase
      .from('ofertas')
      .upsert(payload, { onConflict: 'codigo' });

    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// ROTA: VENDEDOR CADASTRAR NOVO CLIENTE (Com código S1, S2...)
// ==========================================
// ==========================================
// ROTA: VENDEDOR CADASTRAR NOVO CLIENTE (Corrigida)
// ==========================================
app.post('/api/vendedor/cliente', async (req, res) => {
  try {
    const { cnpj, razao_social, uf, codigo_representante } = req.body;

    if (!cnpj || !razao_social || !codigo_representante) {
      return res.status(400).json({ ok: false, erro: 'CNPJ, Razão Social e Código de Vendedor são obrigatórios.' });
    }

    const cnpjLimpo = cnpj.replace(/\D/g, '');

    // 1. Verifica se o CNPJ já existe na base de dados
    const { data: clienteExiste } = await supabase
      .from('clientes')
      .select('cnpj, razao_social')
      .eq('cnpj', cnpjLimpo)
      .maybeSingle();

    if (clienteExiste) {
      return res.status(400).json({ 
        ok: false, 
        erro: `O CNPJ ${cnpj} já está cadastrado para: "${clienteExiste.razao_social}".` 
      });
    }

    // 2. Busca o último código com prefixo 'S' para gerar a sequência S1, S2, S3...
    const { data: ultimosClientes } = await supabase
      .from('clientes')
      .select('codigo')
      .ilike('codigo', 'S%');

    let maiorNumero = 0;
    if (ultimosClientes && ultimosClientes.length > 0) {
      ultimosClientes.forEach(c => {
        const num = parseInt(String(c.codigo).replace(/\D/g, ''), 10);
        if (!isNaN(num) && num > maiorNumero) {
          maiorNumero = num;
        }
      });
    }

    const novoCodigo = `S${maiorNumero + 1}`;

    // 3. Monta o objeto tentando os nomes de colunas comuns do banco
    const dadosInserir = {
      codigo: novoCodigo,
      cnpj: cnpjLimpo,
      razao_social: razao_social.trim().toUpperCase(),
      uf: (uf || 'PR').trim().toUpperCase(),
      acesso_liberado: 1
    };

    // Tenta salvar no campo representante/codigo_representante
    try {
      dadosInserir.codigo_representante = codigo_representante;
    } catch(e) {}

    const { error: errIns } = await supabase
      .from('clientes')
      .insert(dadosInserir);

    // Se falhar por causa da coluna 'codigo_representante', tenta com 'representante'
    if (errIns && errIns.message.includes('codigo_representante')) {
      delete dadosInserir.codigo_representante;
      dadosInserir.representante = codigo_representante;
      const { error: errRetry } = await supabase.from('clientes').insert(dadosInserir);
      if (errRetry) throw errRetry;
    } else if (errIns) {
      throw errIns;
    }

    res.json({ 
      ok: true, 
      mensagem: `Cliente cadastrado com sucesso! Código gerado: ${novoCodigo}`,
      codigo: novoCodigo 
    });

  } catch (e) {
    console.error('Erro ao cadastrar cliente:', e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// ROTA: PRODUTOS COM ESTOQUE (Admin)
// ==========================================
app.get('/api/admin/produtos-estoque', async (req, res) => {
  try {
    const itens = [];
    for (let inicio = 0; ; inicio += 200) {
      const { data, error } = await supabase.from('itens_sistema')
        .select('id,codigo,cod_barras,descricao,estoque,preco_venda,ativo,atualizado_em,is_lancamento,is_chegou')
        .gt('estoque', 0).order('descricao', { ascending: true }).order('codigo', { ascending:true })
        .range(inicio, inicio + 199);
      if (error) throw error;
      itens.push(...(data || []));
      if (!data || data.length < 200) break;
    }
    res.json({ ok: true, total: itens.length, itens });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

// ROTA: PEDIDOS DO CLIENTE LOGADO
// ==========================================
// ROTA: PEDIDOS DO CLIENTE (Corrigida)
// ==========================================
app.get('/api/cliente/:cnpj/pedidos', async (req, res) => {
  try {
    const { cnpj } = req.params;
    const { data: pedidos, error } = await supabase
      .from('pedidos02')
      .select('*, itens:pedidos02_itens(*)')
      .eq('cnpj_cliente', cnpj)
      .order('id', { ascending: false });

    if (error) throw error;
    res.json({ ok: true, pedidos: pedidos || [] });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// Rota exclusiva para Autosave (Salvamento automático em segundo plano)
app.post('/api/pedidos/autosave', async (req, res) => {
  return executarPedidoCliente(req.body?.cnpj_cliente, () => gravarPedidoSeguro(req,res,'autosave'));
});
// ==========================================
// ROTAS PARA O SCRAPING (Admin)
// ==========================================

// 1. Listar e Buscar Scraping
app.get('/api/admin/scraping-produtos', async (req, res) => {
  try {
    const { busca, pagina = 1, limite = 50 } = req.query;
    const offset = (pagina - 1) * limite;
    
    let query = supabase.from('scraping_produtos').select('*', { count: 'exact' });
    
    if (busca) {
      query = query.or(`codigo.ilike.%${busca}%,subgrupo.ilike.%${busca}%,marca.ilike.%${busca}%`);
    }
    
    const { data, count, error } = await query
      .order('id', { ascending: false })
      .range(offset, offset + limite - 1);
      
    if (error) throw error;
    
    res.json({ 
      ok: true, 
      total: count || 0, 
      pagina: Number(pagina), 
      totalPaginas: Math.ceil((count || 0) / limite), 
      produtos: data 
    });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// 2. Editar ou Deletar Scraping
app.put('/api/admin/scraping-produtos/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { grupo, subgrupo, marca, descricao_longa } = req.body;
    
    const { error } = await supabase
      .from('scraping_produtos')
      .update({ grupo, subgrupo, marca, descricao_longa })
      .eq('id', id);
      
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// ROTA: CADASTRAR PRODUTO MANUAL NO SCRAPING
// ==========================================
app.post('/api/admin/scraping-produtos', async (req, res) => {
  try {
    const { codigo, cod_barras, grupo, subgrupo, marca, descricao_longa, imagem_url, atributos_json } = req.body;

    if (!codigo || !subgrupo) {
      return res.status(400).json({ ok: false, erro: 'Código e Nome do Produto são obrigatórios.' });
    }

    // Verifica se o produto já existe para não duplicar
    const { data: existente } = await supabase
      .from('scraping_produtos')
      .select('id')
      .eq('codigo', codigo)
      .maybeSingle();

    if (existente) {
      return res.status(400).json({ ok: false, erro: 'Já existe um produto com este código no Scraping.' });
    }

    // Insere o novo produto
    const { error } = await supabase.from('scraping_produtos').insert([{
      site: 'manual', // Identifica que foi cadastrado à mão
      codigo: String(codigo).trim(),
      cod_barras: String(cod_barras || '').trim(),
      grupo: grupo || 'OUTROS',
      subgrupo: subgrupo,
      marca: marca || '',
      descricao_longa: descricao_longa || '',
      imagem_url: imagem_url || '',
      atributos_json: typeof atributos_json === 'string' ? atributos_json : JSON.stringify(atributos_json || {}),
      data_scraping: new Date().toISOString()
    }]);

    if (error) throw error;

    res.json({ ok: true, mensagem: 'Produto cadastrado com sucesso no Scraping!' });
  } catch (e) {
    console.error('Erro ao cadastrar produto manual:', e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// 1. Registra o login do cliente (chamado pelo index.html)
app.post('/api/registrar-login', async (req, res) => {
  try {
    const { cnpj, nome } = req.body;
    // Limpa o CNPJ (apenas números)
    const cnpjLimpo = String(cnpj || '').replace(/\D/g, '');
    
    if (!cnpjLimpo) return res.status(400).json({ok:false,erro:'CNPJ obrigatório.'});
    const { error } = await supabase.from('logins_clientes').insert({
      cnpj: cnpjLimpo, nome_cliente: nome,
      dispositivo: identificarDispositivo(req.get('user-agent'), req.body.touch_points)
    });
    if (error) throw error;
    
    res.json({ ok: true });
  } catch (e) {
    console.error("Erro ao registrar login:", e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});
// 2. Retorna a lista de clientes com o último acesso (chamado pelo vendedor.html)
app.get('/api/vendedor/:codigo/clientes-logins', async (req, res) => {
  try {
    const { codigo } = req.params;
    
    const clientes = await lerCarteiraComAcessos(supabase, codigo, cacheConsultas);
    res.json({ ok: true, clientes });
  } catch (e) {
    console.error('Erro na rota clientes-logins:', e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ==========================================
// ROTAS DO DASHBOARD EXECUTIVO (MÉTRICAS)
// ==========================================

app.get('/api/admin/metricas-pedidos', async (req, res) => {
  try {
    // Lê todas as páginas para não omitir pedidos pelo limite do Supabase.
    const pedidos = [];
    for (let inicio = 0; ; inicio += 200) {
      const { data, error } = await supabase.from('pedidos02')
        .select('id, total, status, data_criacao, cnpj_cliente, codigo_representante')
        .order('id', { ascending: false }).range(inicio, inicio + 199);
      if (error) throw error;
      pedidos.push(...(data || []));
      if (!data || data.length < 200) break;
    }
    const { data: vendedores, error: erroVendedores } = await supabase.from('vendedores').select('codigo_representante,nome');
    if (erroVendedores) throw erroVendedores;
    const nomesVendedores = new Map((vendedores || []).map(v => [String(v.codigo_representante), v.nome]));

    // 2. Extrai apenas os CNPJs únicos dos pedidos
    const cnpjsParaBuscar = [...new Set((pedidos || []).map(p => String(p.cnpj_cliente || '').replace(/\D/g, '')))];
    
    // 3. Busca no banco APENAS os clientes que estão nessa lista de pedidos
    const clientes = [];
    for (let inicio = 0; inicio < cnpjsParaBuscar.length; inicio += 200) {
      const { data, error } = await supabase.from('clientes')
        .select('codigo, cnpj, nome_fantasia, razao_social, uf')
        .in('cnpj', cnpjsParaBuscar.slice(inicio, inicio + 200));
      if (error) throw error;
      clientes.push(...(data || []));
    }

    // 4. Cria o mapa
    const mapaClientes = {};
    (clientes || []).forEach(c => {
      const cnpjLimpo = String(c.cnpj || '').replace(/\D/g, '');
      mapaClientes[cnpjLimpo] = c;
    });

    // 5. Junta os dados
    const formatados = (pedidos || []).map(p => {
      const cnpjLimpoPedido = String(p.cnpj_cliente || '').replace(/\D/g, '');
      const cli = mapaClientes[cnpjLimpoPedido] || {};
      
      return {
        id: p.id,
        total: p.total,
        status: p.status,
        data_criacao: p.data_criacao,
        // The existing save RPC refreshes this timestamp on draft saves and submission.
        ultima_alteracao: p.data_criacao,
        data_envio: String(p.status||'').trim().toUpperCase()==='ENVIADO' ? p.data_criacao : null,
        cnpj_cliente: p.cnpj_cliente,
        codigo_representante: p.codigo_representante,
        nome_vendedor: nomesVendedores.get(String(p.codigo_representante)) || '',
        codigo_cliente: cli.codigo || '',
        razao_social: cli.razao_social || '',
        nome_cliente: cli.nome_fantasia || cli.razao_social || 'Não encontrado',
        uf: cli.uf || 'N/A'
      };
    });

    res.json({ ok: true, pedidos: formatados });
  } catch (e) {
    console.error('Erro em metricas-pedidos:', e);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// Resumo agregado: não envia o histórico individual de acessos ao navegador.
app.get('/api/admin/metricas-resumo', async (req, res) => {
  try {
    // Cache próprio: logins individuais não devem invalidar e reler todo o histórico.
    const resumo = await cacheConsultas.obter('relatorio-executivo:clientes-acessos', 300000, async () => {
      const { count, error } = await supabase.from('clientes').select('cnpj', { count: 'exact', head: true });
      if (error) throw error;
      const dias = new Map(), clientes = new Set(), horas = Array(24).fill(0);
      const formato = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
      const agora = Date.now();
      for (let inicio = 0; ; inicio += 1000) {
        const { data, error } = await supabase.from('logins_clientes').select('cnpj,data_login')
          .lte('data_login', new Date(agora).toISOString())
          .order('data_login', { ascending: true }).order('cnpj', { ascending: true }).range(inicio, inicio + 999);
        if (error) throw error;
        for (const login of data || []) {
          let valor = login.data_login;
          if (typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(valor) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(valor)) valor = valor.replace(' ', 'T') + 'Z';
          const instante = new Date(valor);
          if (!valor || !Number.isFinite(instante.getTime()) || instante.getTime() > agora) continue;
          const partes = Object.fromEntries(formato.formatToParts(instante).map(p => [p.type, p.value]));
          const dia = `${partes.year}-${partes.month}-${partes.day}`, hora = Number(partes.hour);
          if (!dias.has(dia)) dias.set(dia, { dia, acessos: 0, clientes: new Set() });
          const linha = dias.get(dia), documento = String(login.cnpj || '').replace(/\D/g, '');
          linha.acessos++; horas[hora]++;
          if (documento) { linha.clientes.add(documento); clientes.add(documento); }
        }
        if (!data || data.length < 1000) break;
      }
      return { total_clientes: count, clientes_acessaram: clientes.size, horas,
        dias: [...dias.values()].sort((a,b) => a.dia.localeCompare(b.dia)).map(d => ({ dia: d.dia, acessos: d.acessos, clientes: d.clientes.size })),
        atualizado_em: new Date().toISOString() };
    });
    res.json({ ok: true, ...resumo });
  } catch (e) { res.status(500).json({ ok: false, erro: 'Não foi possível consultar o resumo de clientes e acessos.' }); }
});

app.get('/api/admin/metricas-logins', async (req, res) => {
  try {
    const todos = [];
    for(let inicio=0; ;inicio+=200){
      const {data,error}=await supabase.from('logins_clientes').select('cnpj,data_login,dispositivo')
        .order('data_login',{ascending:false}).order('cnpj',{ascending:true}).range(inicio,inicio+199);
      if(error)throw error;
      todos.push(...(data||[]));if(!data||data.length<200)break;
    }
    const recentes=todos.slice(0,50);
    const limite=Date.now()-30*24*60*60*1000;
    const historico=todos.filter(l=>new Date(l.data_login).getTime()>=limite);
    const dispositivos={celular:0,computador:0,tablet:0,nao_identificado:0};
    historico.forEach(l=>{const tipo=Object.hasOwn(dispositivos,l.dispositivo)?l.dispositivo:'nao_identificado';dispositivos[tipo]++;});
    const limpar=v=>String(v||'').replace(/\D/g,'');
    const unicos=new Set(todos.map(l=>limpar(l.cnpj)).filter(Boolean));
    const codigos=[...new Set(recentes.map(l=>limpar(l.cnpj)).filter(Boolean))];
    const mapa=new Map();
    if(codigos.length){
      const {data,error}=await supabase.from('clientes').select('cnpj,nome_fantasia,razao_social,uf').in('cnpj',codigos);
      if(error)throw error;
      (data||[]).forEach(c=>mapa.set(limpar(c.cnpj),c));
    }
    const logins=recentes.map(l=>{const c=mapa.get(limpar(l.cnpj))||{};return {
      cnpj:l.cnpj,data_login:l.data_login,dispositivo:l.dispositivo||'nao_identificado',
      nome_cliente:c.nome_fantasia||c.razao_social||l.cnpj,uf:c.uf||'—'
    }});
    res.json({ok:true,total_logins:unicos.size,total_acessos:todos.length,logins,logins_historico:historico,
      dispositivos,dispositivos_periodo_dias:30});
  }catch(e){res.status(500).json({ok:false,erro:e.message});}
});

// ROTA: Top Produtos Removidos/Diminuídos do Carrinho
app.get('/api/admin/metricas-intencoes', async (req, res) => {
  try {
    const { data: acoes, error } = await supabase
      .from('log_acoes_cliente')
      .select('*');

    if (error) throw error;

    const contagem = {};
    (acoes || []).forEach(a => {
      const chave = `${a.codigo_produto}__${a.descricao_produto}`;
      if (!contagem[chave]) {
        contagem[chave] = { codigo: a.codigo_produto, descricao: a.descricao_produto, total: 0 };
      }
      contagem[chave].total++;
    });

    // Ordena do mais removido para o menos
    const ranking = Object.values(contagem)
      .sort((a, b) => b.total - a.total)
      .slice(0, 10); // Pega os Top 10

    res.json({ ok: true, ranking });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});
// Enviar mensagem
app.post('/api/mensagens', async (req, res) => {
  try {
    const { cnpj_cliente, codigo_representante, remetente, texto } = req.body;
    const { error } = await supabase.from('mensagens').insert({
      cnpj_cliente, codigo_representante, remetente, texto
    });
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

// Buscar mensagens do vendedor com o cliente
app.get('/api/mensagens/:cnpj/:codigoRep', async (req, res) => {
  try {
    const { cnpj, codigoRep } = req.params;
    const { data, error } = await supabase
      .from('mensagens')
      .select('*')
      .eq('cnpj_cliente', cnpj)
      .eq('codigo_representante', codigoRep)
      .order('data_criacao', { ascending: true });
    if (error) throw error;
    res.json({ ok: true, mensagens: data });
  } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
});

app.delete('/api/admin/scraping-produtos/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabase.from('scraping_produtos').delete().eq('id', id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// 2. ROTA PARA CRIAR OU ATUALIZAR PEDIDO (RASCUNHO OU ENVIADO)
// 2. SALVAR RASCUNHO OU FINALIZAR PEDIDO
app.post('/api/pedidos', async (req, res) => {
  return executarPedidoCliente(req.body?.cnpj_cliente, () => gravarPedidoSeguro(req,res,'salvar'));
});
// Objeto em memória ou persistido no teu banco de dados/JSON
let configuracoesRegras = {
  ofertas_data_inicio: "",
  ofertas_data_fim: "",
  tabela_data_inicio: "",
  tabela_data_fim: ""
};

// GET: Retorna as regras cadastradas
app.get('/api/regras', (req, res) => {
  res.json({ ok: true, regras: configuracoesRegras });
});

// POST: Salva as regras vindas do painel Admin
app.post('/api/regras', (req, res) => {
  const { ofertas_data_inicio, ofertas_data_fim, tabela_data_inicio, tabela_data_fim } = req.body;
  configuracoesRegras = { ofertas_data_inicio, ofertas_data_fim, tabela_data_inicio, tabela_data_fim };
  
  res.json({ ok: true, mensagem: "Regras salvas com sucesso!" });
});



// ROTA DELETAR FAMÍLIA CORRIGIDA
app.delete('/api/familias/:id', async (req, res) => {
  const idFamilia = parseInt(req.params.id, 10);

  if (isNaN(idFamilia)) {
    return res.status(400).json({ ok: false, erro: "ID da família inválido." });
  }

  try {
    // Apaga a família da tabela correta no Supabase
    const { error } = await supabase
      .from('catalogo_familias')
      .delete()
      .eq('id', idFamilia);

    if (error) {
      console.error("Erro Supabase ao deletar família:", error);
      throw error;
    }

    return res.json({ ok: true, mensagem: "Família excluída e produtos liberados!" });

  } catch (error) {
    console.error("Erro interno ao deletar família:", error);
    return res.status(500).json({ ok: false, erro: error.message || "Erro ao deletar família." });
  }
});


app.listen(PORT, () => console.log(`🚀 Servidor rodando em http://localhost:${PORT}`));
