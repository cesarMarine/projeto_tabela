(() => {
  const painel = document.getElementById('painelMetricasVendedor');
  if (!painel) return;
  const zona = 'America/Sao_Paulo';
  const hoje = () => new Intl.DateTimeFormat('sv-SE', { timeZone: zona }).format(new Date());
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const moeda = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const horario = (v, comData = false) => {
    if(typeof v==='string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(v) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(v))v=v.replace(' ','T')+'Z';
    if (!v || !Number.isFinite(Date.parse(v))) return 'Não informado';
    return new Intl.DateTimeFormat('pt-BR', { timeZone: zona, ...(comData ? { day: '2-digit', month: '2-digit' } : {}), hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(v));
  };
  const nomes = { celular: 'Celular', computador: 'Computador', tablet: 'Tablet', nao_identificado: 'Não informado' };
  const el = id => painel.querySelector('#' + id);
  let vendedor = null, senha = '', dados = null, timer = null, versao = 0, emAndamento = null;
  let paginaAcessos = 0, paginaRascunhos = 0;
  let filtroCarteira='dia', paginaCarteira=0;
  let ultimaCargaCompleta=0;
  painel.innerHTML = `<style>
    #painelMetricasVendedor .met-barra { display:flex; gap:10px; flex-wrap:wrap; align-items:center; justify-content:space-between; }
    #painelMetricasVendedor .met-filtros { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
    #painelMetricasVendedor input { padding:8px; border:1px solid #cbd5e1; border-radius:6px; }
    #painelMetricasVendedor .met-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px; margin:16px 0; }
    #painelMetricasVendedor .met-item { padding:14px; background:#f8fafc; border:1px solid #e2e8f0; border-top:3px solid #0d3b66; border-radius:9px; }
    #painelMetricasVendedor .met-item h3 { font-size:.75rem; color:#475569; margin-bottom:8px; }
    #painelMetricasVendedor .met-item strong { display:block; font-size:1.35rem; color:#0d3b66; overflow-wrap:anywhere; }
    #painelMetricasVendedor small { display:block; font-size:.73rem; color:#64748b; line-height:1.6; margin-top:6px; }
    #painelMetricasVendedor .met-aparelhos { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px; }
    #painelMetricasVendedor .met-aparelhos span { padding:6px 10px; background:#eff6ff; color:#1e40af; border-radius:7px; font-size:.75rem; }
    #painelMetricasVendedor details { margin-top:12px; border-top:1px solid #e2e8f0; padding-top:12px; }
    #painelMetricasVendedor summary { cursor:pointer; color:#0d3b66; font-weight:700; }
    #painelMetricasVendedor .met-tabela { overflow-x:auto; }
    #painelMetricasVendedor table { min-width:590px; }
    #painelMetricasVendedor .met-paginas { display:flex; gap:10px; flex-wrap:wrap; justify-content:flex-end; align-items:center; margin-top:10px; font-size:.8rem; }
    #painelMetricasVendedor .met-recente { color:#047857; font-weight:700; }
    @media(max-width:480px) { #painelMetricasVendedor .met-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } #painelMetricasVendedor .met-item { padding:10px; } #painelMetricasVendedor .met-item strong { font-size:1.1rem; } }
  </style>
  <div class="met-barra"><h2 style="margin:0;border:0;">Acompanhamento da minha carteira</h2><div class="met-filtros"><label for="met-data">Dia</label><input id="met-data" type="date"><button type="button" class="btn-toggle-detalhe" id="met-atualizar">Atualizar</button></div></div>
  <small>Acompanhe seus clientes e abra os rascunhos para ver os produtos. Presença atualizada a cada 30 segundos; acessos e pedidos a cada 2 minutos, com esta tela visível.</small>
  <p id="met-status" role="status" aria-live="polite" style="font-size:.8rem;margin-top:10px;color:#475569;">Entre para consultar os indicadores.</p>
  <div class="pro-grid" id="met-pro-cartoes"></div>
  <div class="pro-barra"><h3>Minha carteira em movimento</h3><input id="met-pro-busca" type="search" placeholder="Buscar cliente por nome ou código" aria-label="Buscar cliente"><select id="met-pro-filtro" aria-label="Filtrar atividade dos clientes"><option value="dia">Acessaram no dia</option><option value="online">Catálogo aberto agora</option><option value="montando">Montando agora</option><option value="rascunhos">Com rascunho</option><option value="acessaram">Já acessaram</option><option value="nunca">Sem acesso registrado</option><option value="todos">Toda a carteira</option></select></div>
  <small id="met-pro-contexto"></small><div id="met-pro-clientes" class="pro-clientes"></div><div id="met-pro-paginas" class="met-paginas"></div>
  <details id="met-outros"><summary>Outros indicadores, resultados por mês e relatórios</summary>
  <div class="met-grid">
    <div class="met-item"><h3>Clientes com página aberta agora</h3><strong id="met-online">—</strong><small>Catálogo visível nos últimos 3 minutos. Contagem por cliente, sem repetir abas.</small></div>
    <div class="met-item"><h3>Montando pedido agora</h3><strong id="met-montando-agora">—</strong><small>Carrinho com itens e interação nos últimos 3 minutos. Precisa acessar o catálogo atualizado.</small></div>
    <div class="met-item"><h3>Clientes que acessaram no dia</h3><strong id="met-acessaram">—</strong><small id="met-carteira">Clientes distintos da sua carteira.</small></div>
    <div class="met-item"><h3>Clientes com rascunho</h3><strong id="met-clientes-rascunho">—</strong><small id="met-abertos">Rascunhos em aberto de qualquer data.</small></div>
    <div class="met-item"><h3>Rascunhos atualizados (15 min)</h3><strong id="met-recentes">—</strong><small>Clientes com rascunho alterado nos últimos 15 minutos. Não indica presença online.</small></div>
    <div class="met-item"><h3>Pedidos enviados no dia</h3><strong id="met-enviados">—</strong><small>Envios registrados pela tabela.</small></div>
    <div class="met-item"><h3>Valor enviado no dia</h3><strong id="met-valor-enviado">—</strong><small>Pedidos enviados, sem comprovação de faturamento.</small></div>
    <div class="met-item"><h3>Valor em rascunhos</h3><strong id="met-valor-rascunho">—</strong><small>Total em aberto, de qualquer data.</small></div>
  </div>
  <section class="met-desempenho" aria-label="Resultado por período">
    <div class="met-barra"><h2 style="margin:0;border:0">Meu resultado por mês</h2><div class="met-filtros">
      <label for="met-periodo">Período</label><select id="met-periodo"><option value="ano">Este ano</option><option value="mes">Este mês</option><option value="12meses">Últimos 12 meses</option><option value="personalizado">Escolher datas</option></select>
      <label for="met-inicio">De</label><input id="met-inicio" type="date" max="${hoje()}"><label for="met-fim">Até</label><input id="met-fim" type="date" max="${hoje()}"><button type="button" class="btn-toggle-detalhe" id="met-aplicar-periodo">Aplicar período</button>
    </div></div>
    <small>Somente pedidos enviados de clientes da carteira atual. Rascunhos e cancelados ficam fora. O mês usa a data do envio registrada no sistema, em Brasília.</small>
    <div class="met-grid">
      <div class="met-item"><h3>Valor enviado no período</h3><strong id="met-periodo-valor">—</strong><small>Volume de pedidos recebidos pelo vendedor.</small></div>
      <div class="met-item"><h3>Pedidos no período</h3><strong id="met-periodo-pedidos">—</strong><small>Pedidos enviados pelos clientes.</small></div>
      <div class="met-item"><h3>Ticket médio</h3><strong id="met-periodo-ticket">—</strong><small>Valor enviado dividido pelos pedidos.</small></div>
      <div class="met-item"><h3>Clientes que compraram</h3><strong id="met-periodo-clientes">—</strong><small id="met-periodo-carteira">Clientes distintos no período.</small></div>
    </div>
    <div class="met-tabela"><table><thead><tr><th>Mês de venda</th><th>Pedidos</th><th>Clientes</th><th>Valor enviado</th><th>Ticket médio</th><th></th></tr></thead><tbody id="met-meses"></tbody></table></div>
    <details><summary>Total de pedidos recebidos por dia</summary><div class="met-tabela"><table><thead><tr><th>Dia</th><th>Pedidos enviados</th><th>Valor</th></tr></thead><tbody id="met-dias"></tbody></table></div><small>Dias sem envio não aparecem nesta lista.</small></details>
  </section>
  <small>Acessos por tipo de aparelho no dia (cada acesso é contado):</small><div class="met-aparelhos" id="met-aparelhos"></div>
  <details><summary id="met-titulo-acessos">Clientes, horários e aparelhos</summary><small>O aparelho é o registrado no último acesso do cliente no dia escolhido. Registros antigos podem não ter essa informação.</small><div class="met-tabela"><table><thead><tr><th>Nº cliente</th><th>Cliente</th><th>Último acesso</th><th>Aparelho</th><th>Acessos no dia</th></tr></thead><tbody id="met-lista-acessos"></tbody></table></div><div class="met-paginas" id="met-paginas-acessos"></div></details>
  <details><summary id="met-titulo-rascunhos">Rascunhos em aberto e última alteração</summary><div class="met-tabela"><table><thead><tr><th>Pedido</th><th>Cliente</th><th>Última alteração</th><th>Atividade</th><th>Valor</th></tr></thead><tbody id="met-lista-rascunhos"></tbody></table></div><div class="met-paginas" id="met-paginas-rascunhos"></div></details></details>`;
  el('met-data').value = hoje();
  el('met-inicio').value = hoje().slice(0,4)+'-01-01';el('met-fim').value = hoje();
  function renderizarCarteira() {
    if(!dados)return;
    const doc=v=>String(v||'').replace(/\D/g,''), numero=v=>Number.isFinite(Number(v))?Number(v):0;
    const presentes=new Map((dados.presenca?.clientes||[]).map(c=>[doc(c.cnpj),c]));
    const acessos=new Map((dados.acessos||[]).map(c=>[doc(c.cnpj),c]));
    const carteira=(dados.carteira||[]).map(c=>{
      const p=presentes.get(doc(c.cnpj)), acesso=acessos.get(doc(c.cnpj));
      return {...c,presenca:p,acesso,ultimo:p?.ultimo_sinal||acesso?.ultimo_acesso||c.ultimo_acesso,
        rascunhos:(dados.rascunhos||[]).filter(r=>doc(r.cnpj)===doc(c.cnpj))};
    });
    const nunca=carteira.filter(c=>!c.ultimo&&!c.acesso).length;
    const acessaramHoje=dados.data===hoje()?new Set([...acessos.keys(),...presentes.keys()]).size:dados.clientes_acessaram;
    const cards=[['online','Catálogo aberto',dados.presenca?.clientes_ativos||0],['montando','Montando agora',dados.presenca?.clientes_montando||0],['dia','Acessaram no dia',acessaramHoje],['rascunhos','Com rascunho',dados.clientes_com_rascunho],['nunca','Sem acesso registrado',nunca]];
    el('met-pro-cartoes').innerHTML=cards.map(([f,n,v])=>`<button type="button" data-carteira-filtro="${f}" aria-pressed="${filtroCarteira===f}"><span>${n}</span><strong>${numero(v)}</strong></button>`).join('')+`<div><span>Pedidos enviados no dia</span><strong>${numero(dados.pedidos_enviados)}</strong><small>${esc(moeda(dados.valor_enviado))}</small></div>`;
    const termo=String(el('met-pro-busca').value||'').trim().normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
    const lista=carteira.filter(c=>{
      const corresponde=({dia:!!c.acesso||(dados.data===hoje()&&!!c.presenca),online:!!c.presenca,montando:!!c.presenca?.montando,rascunhos:c.rascunhos.length>0,acessaram:!!c.ultimo||!!c.acesso,nunca:!c.ultimo&&!c.acesso,todos:true})[filtroCarteira];
      return corresponde && `${c.codigo_cliente} ${c.nome_cliente}`.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().includes(termo);
    }).sort((a,b)=>Number(!!b.presenca?.montando)-Number(!!a.presenca?.montando)||Number(!!b.presenca)-Number(!!a.presenca)||String(b.ultimo||'').localeCompare(String(a.ultimo||''))||String(a.nome_cliente).localeCompare(String(b.nome_cliente),'pt-BR'));
    paginaCarteira=Math.max(0,Math.min(paginaCarteira,Math.ceil(lista.length/12)-1));
    el('met-pro-contexto').textContent=`${lista.length} cliente(s) neste filtro · Dia: ${dados.data.split('-').reverse().join('/')} · 00:00 a 23:59:59, Brasília. Presença é o sinal recebido nos últimos 3 minutos. Sem acesso registrado considera o histórico disponível.`;
    el('met-pro-clientes').innerHTML=lista.slice(paginaCarteira*12,paginaCarteira*12+12).map(c=>{
      const p=c.presenca,itens=p?.itens||[];
      return `<article class="pro-cliente ${p?.montando?'pro-montando':p?'pro-online':''}"><div class="pro-barra"><strong>${esc(c.nome_cliente)}</strong><span class="pro-situacao">${p?.montando?'Montando pedido':p?'Catálogo aberto':c.rascunhos.length?'Rascunho em aberto':c.ultimo?'Já acessou':'Sem acesso registrado'}</span></div><small>Cliente ${esc(c.codigo_cliente)} · ${esc(c.uf||'')} · Último sinal/acesso: ${c.ultimo?esc(horario(c.ultimo,true)):'Sem registro'}</small>${c.acesso?`<small>Acessou no dia às ${esc(horario(c.acesso.ultimo_acesso))}</small>`:''}${itens.length?`<details><summary>Carrinho atual · ${itens.length}${itens.length===100?'+':''} produto(s)</summary><ul>${itens.map(i=>`<li><strong>${esc(i.quantidade)} ×</strong> ${esc(i.codigo)} · ${esc(i.descricao)}</li>`).join('')}</ul><small>Prévia do catálogo aberto; o rascunho salvo pode ainda estar sendo atualizado.</small></details>`:''}${c.rascunhos.map(r=>`<button type="button" class="btn-toggle-detalhe" data-abrir-rascunho="${esc(r.id)}">Ver itens do rascunho #${esc(r.id)} · ${esc(moeda(r.total))}</button>`).join('')}</article>`;
    }).join('')||'<p>Nenhum cliente neste filtro.</p>';
    el('met-pro-paginas').innerHTML=`<button type="button" data-carteira-pagina="-1" ${paginaCarteira===0?'disabled':''}>Anterior</button><span>${paginaCarteira+1} / ${Math.max(1,Math.ceil(lista.length/12))}</span><button type="button" data-carteira-pagina="1" ${paginaCarteira*12+12>=lista.length?'disabled':''}>Próxima</button>`;
  }
  function renderizarDesempenho() {
    const p=dados.desempenho;if(!p)return;
    el('met-periodo-valor').textContent=moeda(p.valor);el('met-periodo-pedidos').textContent=p.pedidos;
    el('met-periodo-ticket').textContent=moeda(p.ticket_medio);el('met-periodo-clientes').textContent=p.clientes_compraram;
    el('met-periodo-carteira').textContent=`${Number(p.percentual_carteira||0).toFixed(1)}% da carteira atual enviou pedido.`;
    el('met-meses').innerHTML=p.meses.map(m=>`<tr><td><strong>${esc(new Intl.DateTimeFormat('pt-BR',{month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(m.mes+'-01T12:00:00Z')))}</strong></td><td>${esc(m.pedidos)}</td><td>${esc(m.clientes)}</td><td><strong>${esc(moeda(m.valor))}</strong></td><td>${esc(moeda(m.ticket_medio))}</td><td><button type="button" class="btn-toggle-detalhe" data-mes-vendedor="${esc(m.mes)}">Ver pedidos</button></td></tr>`).join('')||'<tr><td colspan="6">Nenhum mês no período.</td></tr>';
    el('met-dias').innerHTML=p.dias.map(d=>`<tr><td>${esc(d.data.split('-').reverse().join('/'))}</td><td>${esc(d.pedidos)}</td><td>${esc(moeda(d.valor))}</td></tr>`).join('')||'<tr><td colspan="3">Nenhum pedido enviado neste período.</td></tr>';
  }
  function paginacao(tipo, pagina, tamanho) {
    const paginas = Math.max(1, Math.ceil(tamanho / 10));
    el('met-paginas-' + tipo).innerHTML = `<button type="button" class="btn-toggle-detalhe" data-pagina="${tipo}" data-delta="-1" ${pagina === 0 ? 'disabled' : ''}>Anterior</button><span>${tamanho} registro(s) · ${pagina + 1} / ${paginas}</span><button type="button" class="btn-toggle-detalhe" data-pagina="${tipo}" data-delta="1" ${pagina >= paginas - 1 ? 'disabled' : ''}>Próxima</button>`;
  }
  function tabelas() {
    if (!dados) return;
    paginaAcessos = Math.max(0, Math.min(paginaAcessos, Math.ceil(dados.acessos.length / 10) - 1));
    paginaRascunhos = Math.max(0, Math.min(paginaRascunhos, Math.ceil(dados.rascunhos.length / 10) - 1));
    el('met-titulo-acessos').textContent = `Clientes, horários e aparelhos (${dados.acessos.length})`;
    el('met-titulo-rascunhos').textContent = `Rascunhos em aberto e última alteração (${dados.rascunhos.length})`;
    el('met-lista-acessos').innerHTML = dados.acessos.slice(paginaAcessos * 10, paginaAcessos * 10 + 10).map(c => `<tr><td>${esc(c.codigo_cliente || '—')}</td><td>${esc(c.nome_cliente)} <span class="badge-uf">${esc(c.uf)}</span></td><td>${esc(horario(c.ultimo_acesso))}</td><td>${esc(nomes[c.dispositivo] || nomes.nao_identificado)}</td><td>${esc(c.quantidade_acessos)}</td></tr>`).join('') || '<tr><td colspan="5">Nenhum cliente da carteira acessou neste dia.</td></tr>';
    el('met-lista-rascunhos').innerHTML = dados.rascunhos.slice(paginaRascunhos * 10, paginaRascunhos * 10 + 10).map(p => `<tr><td>#${esc(p.id)}</td><td>${esc(p.codigo_cliente || '—')} — ${esc(p.nome_cliente)}</td><td>${esc(horario(p.ultima_alteracao, true))}</td><td class="${p.alterado_recentemente ? 'met-recente' : ''}">${p.alterado_recentemente ? 'Alterado nos últimos 15 min' : 'Em aberto'}</td><td>${esc(moeda(p.total))}</td></tr>`).join('') || '<tr><td colspan="5">Nenhum rascunho em aberto na carteira.</td></tr>';
    paginacao('acessos', paginaAcessos, dados.acessos.length); paginacao('rascunhos', paginaRascunhos, dados.rascunhos.length);
  }
  function renderizar() {
    el('met-online').textContent=dados.presenca?.clientes_ativos??0;
    el('met-montando-agora').textContent=dados.presenca?.clientes_montando??0;
    const campos = { 'met-acessaram': dados.clientes_acessaram, 'met-clientes-rascunho': dados.clientes_com_rascunho,
      'met-recentes': dados.clientes_rascunho_recente, 'met-enviados': dados.pedidos_enviados,
      'met-valor-enviado': moeda(dados.valor_enviado), 'met-valor-rascunho': moeda(dados.valor_rascunhos) };
    Object.entries(campos).forEach(([id, valor]) => { el(id).textContent = valor; });
    el('met-carteira').textContent = `${dados.clientes_acessaram} de ${dados.total_clientes} clientes da carteira · ${dados.total_acessos} acesso(s).`;
    el('met-abertos').textContent = `${dados.quantidade_rascunhos} rascunho(s) em aberto, de qualquer data.`;
    el('met-aparelhos').innerHTML = Object.entries(nomes).map(([id, nome]) => `<span>${nome}: <strong>${Number(dados.dispositivos[id]) || 0}</strong></span>`).join('');
    tabelas();renderizarDesempenho();renderizarCarteira();
  }
  function atualizar(opcoes) {
    if (!vendedor || document.hidden) return Promise.resolve();
    if (emAndamento) return emAndamento;
    const atual = ++versao, data = el('met-data').value, inicio = el('met-inicio').value, fim = el('met-fim').value;
    const apenasPresenca=opcoes===true && dados && Date.now()-ultimaCargaCompleta<120000 && dados.data===data;
    el('met-atualizar').disabled = true; el('met-data').disabled = true;
    el('met-status').textContent = 'Atualizando indicadores…';
    emAndamento = (async () => {
      try {
        const resposta = await fetch(`/api/vendedor/${encodeURIComponent(vendedor.codigo)}/metricas?data=${encodeURIComponent(data)}&inicio=${encodeURIComponent(inicio)}&fim=${encodeURIComponent(fim)}${apenasPresenca?'&presenca=1':''}`, { cache: 'no-store', headers: { 'x-vendedor-senha': senha },signal:typeof AbortSignal!=='undefined'&&typeof AbortSignal.timeout==='function'?AbortSignal.timeout(15000):undefined });
        const j = await resposta.json();
        if (atual !== versao) return;
        if (!resposta.ok || !j.ok) throw new Error(j.erro || 'Falha ao atualizar os indicadores.');
        if(apenasPresenca){dados={...dados,presenca:j.presenca};}else{dados=j.metricas;ultimaCargaCompleta=Date.now();}
        renderizar();
        el('met-status').textContent = `${apenasPresenca?'Presença conferida':'Atualizado'} às ${horario(apenasPresenca?j.atualizado_em:dados.atualizado_em)} · Brasília. Pedidos e acessos: ${horario(dados.atualizado_em)}.`;
      } catch (e) {
        if (atual === versao) el('met-status').textContent = `${e.message} ${dados ? `Mantidos os dados de ${dados.data}, atualizados às ${horario(dados.atualizado_em)}.` : 'Use Atualizar para tentar novamente.'}`;
      } finally {
        if (atual === versao) { emAndamento = null; el('met-atualizar').disabled = false; el('met-data').disabled = false; }
      }
    })();
    return emAndamento;
  }
  el('met-atualizar').addEventListener('click', atualizar);
  el('met-pro-busca').addEventListener('input',()=>{paginaCarteira=0;renderizarCarteira();});
  el('met-pro-filtro').addEventListener('change',()=>{filtroCarteira=el('met-pro-filtro').value;paginaCarteira=0;renderizarCarteira();});
  el('met-aplicar-periodo').addEventListener('click', atualizar);
  for(const id of ['met-inicio','met-fim'])el(id).addEventListener('change',()=>{el('met-periodo').value='personalizado';});
  el('met-periodo').addEventListener('change',()=>{
    const escolha=el('met-periodo').value, dia=hoje();if(escolha==='personalizado')return;
    el('met-fim').value=dia;
    el('met-inicio').value=escolha==='mes'?dia.slice(0,7)+'-01':escolha==='ano'?dia.slice(0,4)+'-01-01':new Date(Date.UTC(Number(dia.slice(0,4)),Number(dia.slice(5,7))-12,1)).toISOString().slice(0,10);
    atualizar();
  });
  el('met-data').addEventListener('change', () => { paginaAcessos = 0; paginaRascunhos = 0; atualizar(); });
  painel.addEventListener('click', e => {
    const filtro=e.target.closest('[data-carteira-filtro]');
    if(filtro){filtroCarteira=filtro.dataset.carteiraFiltro||filtro.dataset['carteira-filtro'];el('met-pro-filtro').value=filtroCarteira;paginaCarteira=0;renderizarCarteira();return;}
    const pagina=e.target.closest('[data-carteira-pagina]');
    if(pagina&&!pagina.disabled){paginaCarteira+=Number(pagina.dataset.carteiraPagina||pagina.dataset['carteira-pagina']);renderizarCarteira();return;}
    const rascunho=e.target.closest('[data-abrir-rascunho]');
    if(rascunho){window.abrirRascunhoVendedor?.(rascunho.dataset.abrirRascunho);return;}
    const mes=e.target.closest('[data-mes-vendedor]');
    if(mes && dados?.desempenho){
      const m=mes.dataset.mesVendedor,[a,n]=m.split('-').map(Number),p=dados.desempenho;
      const inicio=p.inicio>m+'-01'?p.inicio:m+'-01',ultimo=new Date(Date.UTC(a,n,0)).toISOString().slice(0,10),fim=p.fim<ultimo?p.fim:ultimo;
      window.filtrarPedidosVendedor?.(inicio,fim);return;
    }
    const botao = e.target.closest('[data-pagina]');
    if (!botao || botao.disabled || !dados) return;
    if (botao.dataset.pagina === 'acessos') paginaAcessos += Number(botao.dataset.delta);
    else paginaRascunhos += Number(botao.dataset.delta);
    tabelas();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) atualizar(); });
  window.painelVendedorMetricas = {
    iniciar(usuario, credencial) {
      vendedor = usuario; senha = credencial;
      if (timer) clearInterval(timer);
      timer = setInterval(()=>atualizar(true), 30000);
      return atualizar();
    }, atualizar
  };
})();
