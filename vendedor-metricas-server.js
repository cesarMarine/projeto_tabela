import { criarCacheConsultas } from './cache-consultas.js';
const zona = 'America/Sao_Paulo';
const documento = v => String(v || '').replace(/\D/g, '');
// Datas sem fuso retornadas por timestamp do Postgres guardam o UTC enviado pelo sistema.
const instante = v => Date.parse(typeof v === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(v) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(v) ? v.replace(' ','T')+'Z' : v);
const tipos = ['celular', 'computador', 'tablet', 'nao_identificado'];
export const dataBrasilia = agora => new Intl.DateTimeFormat('sv-SE', { timeZone: zona }).format(agora);

export function limitesDiaBrasilia(data) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Error('Data inválida.');
  const [ano, mes, dia] = data.split('-').map(Number);
  const alvo = Date.UTC(ano, mes - 1, dia);
  if (new Date(alvo).toISOString().slice(0, 10) !== data) throw new Error('Data inválida.');
  const formato = new Intl.DateTimeFormat('en-CA', { timeZone: zona, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const meiaNoite = referencia => {
    let valor = referencia;
    for (let i = 0; i < 3; i++) {
      const p = Object.fromEntries(formato.formatToParts(new Date(valor)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
      valor += referencia - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    }
    return new Date(valor).toISOString();
  };
  return { inicio: meiaNoite(alvo), fim: meiaNoite(alvo + 86400000) };
}

export function resumirMetricas({ clientes, pedidos, logins, data, agora = new Date() }) {
  const { inicio, fim } = limitesDiaBrasilia(data);
  const desde = instante(inicio), ate = instante(fim), agoraMs = agora.getTime();
  const carteira = new Map(clientes.map(c => [documento(c.cnpj), c]).filter(([id]) => id));
  const identidade = id => {
    const c = carteira.get(id) || {};
    return { cnpj: id, codigo_cliente: c.codigo || '', nome_cliente: c.nome_fantasia || c.razao_social || 'Cliente sem nome', uf: c.uf || '' };
  };
  const centavos = valor => { const n = Number(valor); return Number.isFinite(n) ? Math.round(n * 100) : 0; };
  const proprios = pedidos.filter(p => carteira.has(documento(p.cnpj_cliente)));
  const rascunhos = proprios.filter(p => String(p.status || '').trim().toUpperCase() === 'RASCUNHO');
  const enviados = proprios.filter(p => String(p.status || '').trim().toUpperCase() === 'ENVIADO' && instante(p.data_criacao) >= desde && instante(p.data_criacao) < ate);
  const recentes = rascunhos.filter(p => instante(p.data_criacao) >= agoraMs - 15 * 60000 && instante(p.data_criacao) <= agoraMs);
  const acessos = new Map(), dispositivos = Object.fromEntries(tipos.map(t => [t, 0]));
  for (const l of logins) {
    const id = documento(l.cnpj), quando = instante(l.data_login);
    if (!carteira.has(id) || !(quando >= desde && quando < ate)) continue;
    const dispositivo = tipos.includes(l.dispositivo) ? l.dispositivo : 'nao_identificado';
    dispositivos[dispositivo]++;
    let c = acessos.get(id);
    if (!c) { c = { ...identidade(id), quantidade_acessos: 0, ultimo_acesso: null, dispositivo: 'nao_identificado' }; acessos.set(id, c); }
    c.quantidade_acessos++;
    if (!c.ultimo_acesso || quando > instante(c.ultimo_acesso)) { c.ultimo_acesso = l.data_login; c.dispositivo = dispositivo; }
  }
  const abertos = rascunhos.map(p => ({ ...identidade(documento(p.cnpj_cliente)), id: p.id,
    total: centavos(p.total) / 100, ultima_alteracao: p.data_criacao || null,
    alterado_recentemente: recentes.includes(p) })).sort((a, b) => (instante(b.ultima_alteracao) || 0) - (instante(a.ultima_alteracao) || 0));
  return { data, atualizado_em: agora.toISOString(), fuso: zona, janela_minutos: 15,
    total_clientes: carteira.size, clientes_acessaram: acessos.size,
    total_acessos: Object.values(dispositivos).reduce((a, b) => a + b, 0),
    clientes_com_rascunho: new Set(rascunhos.map(p => documento(p.cnpj_cliente))).size,
    clientes_rascunho_recente: new Set(recentes.map(p => documento(p.cnpj_cliente))).size,
    pedidos_enviados: enviados.length, valor_enviado: enviados.reduce((s, p) => s + centavos(p.total), 0) / 100,
    quantidade_rascunhos: rascunhos.length, valor_rascunhos: rascunhos.reduce((s, p) => s + centavos(p.total), 0) / 100,
    dispositivos, acessos: [...acessos.values()].sort((a, b) => instante(b.ultimo_acesso) - instante(a.ultimo_acesso)), rascunhos: abertos };
}

async function paginar(criarConsulta) {
  const linhas = [];
  for (let inicio = 0; ; inicio += 200) {
    const { data, error } = await criarConsulta().range(inicio, inicio + 199);
    if (error) throw error;
    linhas.push(...(data || []));
    if (!data || data.length < 200) return linhas;
  }
}

const historicosAcessos = new WeakMap();
// Primeiro lê o histórico; depois busca só novos acessos. A conferência integral é diária.
export async function lerCarteiraComAcessos(supabase, codigo, cache) {
  return cache.obter(`carteira-acessos:${codigo}`, 300000, async () => {
    const clientes = await paginar(() => supabase.from('clientes').select('*').eq('codigo_representante', codigo).order('cnpj'));
    const documentos = [...new Set(clientes.map(c => documento(c.cnpj)).filter(Boolean))];
    let historicos=historicosAcessos.get(supabase);
    if(!historicos){historicos=new Map();historicosAcessos.set(supabase,historicos);}
    const anterior=historicos.get(codigo), assinatura=documentos.join(','), agora=Date.now();
    const incremental=anterior?.assinatura===assinatura && agora-anterior.integral<86400000;
    const ultimos=new Map(incremental?anterior.ultimos:[]);
    for (let i=0;i<documentos.length;i+=100) {
      const lote=documentos.slice(i,i+100), pendentes=new Set(lote);
      for(let inicio=0;;inicio+=200) {
        let consulta=supabase.from('logins_clientes').select('cnpj,data_login').in('cnpj',lote);
        if(incremental)consulta=consulta.gte('data_login',anterior.desde);
        const {data,error}=await consulta.order('data_login',{ascending:false}).order('cnpj').range(inicio,inicio+199);
        if(error)throw error;
        for(const l of data||[]){
          const id=documento(l.cnpj), quando=instante(l.data_login);
          if(Number.isFinite(quando)){
            if(!ultimos.has(id)||quando>instante(ultimos.get(id)))ultimos.set(id,l.data_login);
            pendentes.delete(id);
          }
        }
        if(!pendentes.size||!data||data.length<200)break;
      }
    }
    if(historicos.size>=150&&!historicos.has(codigo))historicos.delete(historicos.keys().next().value);
    historicos.set(codigo,{assinatura,ultimos,integral:incremental?anterior.integral:agora,desde:new Date(agora-60000).toISOString()});
    return clientes.map(c=>({...c,ultimo_login:ultimos.get(documento(c.cnpj))||null}));
  });
}

export function resumirDesempenho({ pedidos, clientes, inicio, fim }) {
  const limiteInicio = instante(limitesDiaBrasilia(inicio).inicio), limiteFim = instante(limitesDiaBrasilia(fim).fim);
  const carteira = new Set(clientes.map(c => documento(c.cnpj)));
  const enviados = pedidos.filter(p => carteira.has(documento(p.cnpj_cliente)) && String(p.status || '').trim().toUpperCase() === 'ENVIADO' && instante(p.data_criacao) >= limiteInicio && instante(p.data_criacao) < limiteFim);
  const meses = new Map(), dias = new Map();
  const centavos = p => Number.isFinite(Number(p.total)) ? Math.round(Number(p.total) * 100) : 0;
  for (let mes = inicio.slice(0,7); mes <= fim.slice(0,7);) {
    meses.set(mes, { mes, pedidos: 0, centavos: 0, clientes: new Set() });
    const [a,m] = mes.split('-').map(Number);mes = new Date(Date.UTC(a,m,1)).toISOString().slice(0,7);
  }
  for (const p of enviados) {
    const dia = dataBrasilia(new Date(instante(p.data_criacao))), mes = meses.get(dia.slice(0,7));
    mes.pedidos++;mes.centavos += centavos(p);mes.clientes.add(documento(p.cnpj_cliente));
    const d = dias.get(dia) || { data: dia, pedidos: 0, centavos: 0 };d.pedidos++;d.centavos += centavos(p);dias.set(dia,d);
  }
  const valor = enviados.reduce((s,p) => s + centavos(p),0)/100;
  const compradores = new Set(enviados.map(p => documento(p.cnpj_cliente))).size;
  return { inicio, fim, pedidos: enviados.length, valor, ticket_medio: enviados.length ? valor/enviados.length : 0,
    clientes_compraram: compradores, percentual_carteira: carteira.size ? compradores/carteira.size*100 : 0,
    meses: [...meses.values()].reverse().map(m => ({ mes:m.mes,pedidos:m.pedidos,valor:m.centavos/100,clientes:m.clientes.size,ticket_medio:m.pedidos?m.centavos/100/m.pedidos:0 })),
    dias: [...dias.values()].sort((a,b)=>b.data.localeCompare(a.data)).map(d=>({data:d.data,pedidos:d.pedidos,valor:d.centavos/100})) };
}

export function registrarMetricasVendedor(app, supabase, relogio = () => new Date(), cache = criarCacheConsultas(), obterPresenca = () => ({ clientes_ativos: 0, clientes_montando: 0, janela_minutos: 3 })) {
  app.get('/api/vendedor/:codigo/metricas', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const codigo = String(req.params.codigo || '').trim(), senha = req.get('x-vendedor-senha');
    if (!codigo || !senha) return res.status(401).json({ ok: false, erro: 'Entre novamente com código e senha.' });
    const agora = relogio(), data = req.query.data || dataBrasilia(agora);
    const hoje = dataBrasilia(agora), inicio = req.query.inicio || hoje.slice(0,4)+'-01-01', fim = req.query.fim || hoje;
    let limites;
    try {
      limites = limitesDiaBrasilia(data);limitesDiaBrasilia(inicio);limitesDiaBrasilia(fim);
      if (inicio > fim || fim > hoje || (instante(fim)-instante(inicio))/86400000 > 731) throw new Error();
    }
    catch { return res.status(400).json({ ok: false, erro: 'Escolha datas válidas: início até fim, até hoje e no máximo 2 anos.' }); }
    try {
      const { data: vendedor, error: erroVendedor } = await supabase.from('vendedores').select('id').eq('codigo_representante', codigo).eq('ativo', 1).single();
      if (erroVendedor || !vendedor) return res.status(401).json({ ok: false, erro: 'Acesso inválido.' });
      const { data: acesso, error: erroAcesso } = await supabase.from('vendedores_acesso').select('senha').eq('vendedor_id', vendedor.id).single();
      if (erroAcesso || !acesso || acesso.senha !== senha) return res.status(401).json({ ok: false, erro: 'Acesso inválido.' });

      const presencaDaCarteira = clientes => {
        const presenca=obterPresenca(codigo), carteira=new Set(clientes.map(c=>documento(c.cnpj)));
        const presentes=(presenca.clientes||[]).filter(c=>carteira.has(c.cnpj));
        return {...presenca,clientes:presentes,clientes_ativos:presentes.length,clientes_montando:presentes.filter(c=>c.montando).length};
      };
      // Os sinais frequentes não consultam pedidos nem repetem a leitura dos acessos do dia.
      if(req.query.presenca==='1') {
        const clientes=await lerCarteiraComAcessos(supabase,codigo,cache);
        return res.json({ok:true,presenca:presencaDaCarteira(clientes),atualizado_em:agora.toISOString()});
      }

      const metricas = await cache.obter(`metricas:${codigo}:${data}:${inicio}:${fim}`, 60000, async () => {
      const {clientes,pedidos} = await cache.obter(`metricas:${codigo}:base`,60000,async()=>{
        const clientes = await lerCarteiraComAcessos(supabase,codigo,cache);
        const pedidos = clientes.length ? await paginar(() => supabase.from('pedidos02').select('id,cnpj_cliente,total,status,data_criacao').eq('codigo_representante', codigo).order('id')) : [];
        return {clientes,pedidos};
      });
      const documentos = [...new Set(clientes.map(c => documento(c.cnpj)).filter(Boolean))];
      let logins = [], aparelhoDisponivel = true;
      const consultarLogins = async comDispositivo => {
        const resultado = [];
        for (let i = 0; i < documentos.length; i += 100) {
          resultado.push(...await paginar(() => supabase.from('logins_clientes')
            .select(comDispositivo ? 'cnpj,data_login,dispositivo' : 'cnpj,data_login')
            .in('cnpj', documentos.slice(i, i + 100)).gte('data_login', limites.inicio).lt('data_login', limites.fim)
            .order('data_login', { ascending: false }).order('cnpj')));
        }
        return resultado;
      };
      try { logins = await consultarLogins(true); }
      catch (e) {
        if (!['42703', 'PGRST204'].includes(e?.code)) throw e;
        aparelhoDisponivel = false; logins = await consultarLogins(false);
      }
        return { ...resumirMetricas({ clientes, pedidos, logins, data, agora }),
          carteira:clientes.map(c=>({cnpj:documento(c.cnpj),codigo_cliente:c.codigo,nome_cliente:c.nome_fantasia||c.razao_social||'Cliente sem nome',uf:c.uf,ultimo_acesso:c.ultimo_login})),
          desempenho: resumirDesempenho({pedidos,clientes,inicio,fim}), aparelho_disponivel: aparelhoDisponivel };
      });
      res.json({ ok: true, metricas: {...metricas, presenca: presencaDaCarteira(metricas.carteira)} });
    } catch { res.status(500).json({ ok: false, erro: 'Não foi possível carregar os indicadores. Tente novamente.' }); }
  });
}
