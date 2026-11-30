// ============================================================
// CONTROLE DE EMPRÉSTIMOS — App principal
// ============================================================

const DEFAULT_DB = {
  version: '1.0',
  devedores: [],
  emprestimos: [],
  _seq: { devedores: 0, emprestimos: 0 }
};

const App = (() => {
  let db;
  let toastTimer = null;

  // Rede de segurança local: a cada save guardamos a versão anterior do banco.
  // Protege contra edição/exclusão por engano — NÃO protege contra limpar os
  // dados do site (para isso só o backup em arquivo, fora do navegador).
  const SNAPSHOT_KEY = 'emprestimos_snapshots';
  const SNAPSHOT_MAX = 8;
  const BACKUP_KEY = 'emprestimos_ultimo_backup';
  // Backup automático no Telegram: 1 arquivo por dia, e só quando algo mudou.
  const AUTO_KEY = 'emprestimos_backup_auto';
  const AUTO_MAX_ARQUIVOS = 5;
  // Mostrado na tela Backup: com o cache do PWA, só assim dá para saber se o
  // aparelho já recebeu a versão nova. Subir junto com VERSAO no sw.js.
  const APP_VERSAO = 'v35';
  // Lixeira: o que é excluído fica aqui por 7 dias e pode ser restaurado.
  const LIXEIRA_DIAS = 7;
  const LIXEIRA_MAX = 20;
  // Previsão de recebimento: quantos meses (o atual + os seguintes) o
  // dashboard mostra no fluxo de caixa.
  const MESES_PREVISAO = 6;

  // Textos que o app manda pro devedor. Ficam no banco (e no backup), então cada
  // um pode escrever com as próprias palavras; {variaveis} são trocadas na hora
  // de montar a mensagem. Os padrões são exatamente o texto que já era enviado.
  const MODELOS_PADRAO = {
    cobrancaWhats: 'Oi {nome}, tudo bem? Lembrete: Parcela de {valor}, vencimento {vencimento}. Pode pagar quando quiser. Obrigado!',
    cobrancaAssunto: 'Lembrete de pagamento — Parcela de {valor}',
    cobrancaEmail: 'Olá {nome}!\n\nLembrete: Parcela de {valor}, vencimento {vencimento}.\n\nPode pagar quando puder. Qualquer dúvida é só chamar.\n\nObrigado!',
    recibo: 'Oi {nome}, pagamento recebido!\n\nRecebi {valor} em {data_pagamento}, {referencia}.\n{saldo}',
    reciboSaldo: 'Saldo devedor: {saldo}.',
    reciboQuitado: 'Empréstimo quitado — nada mais a receber.',
    cobrancaDevedor: 'Oi {nome}, tudo bem? Segue o que está em aberto:\n\n{lista}\n\nTotal em aberto: {total}',
    extratoDevedor: 'Oi {nome}, tudo bem? Segue o extrato do que você já me pagou:\n\n{lista}\n\nTotal pago: {total}\nSaldo em aberto: {saldo}'
  };

  // id do campo no formulário de edição de cada modelo
  const MODELOS_CAMPOS = {
    cobrancaWhats: 'msgCobWhats',
    cobrancaAssunto: 'msgCobAssunto',
    cobrancaEmail: 'msgCobEmail',
    recibo: 'msgRecibo',
    reciboSaldo: 'msgReciboSaldo',
    reciboQuitado: 'msgReciboQuitado',
    cobrancaDevedor: 'msgCobDevedor',
    extratoDevedor: 'msgExtratoDevedor'
  };

  // Troca {chave} pelo valor; chave desconhecida fica como está, para o usuário
  // ver o que digitou errado em vez de a mensagem sair com um buraco.
  function aplicarModelo(modelo, vars) {
    return String(modelo === null || modelo === undefined ? '' : modelo)
      .replace(/\{([a-z_]+)\}/gi, (bruto, chave) => {
        const k = String(chave).toLowerCase();
        return Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : bruto;
      });
  }

  function getModelos() {
    if (!db.mensagens || typeof db.mensagens !== 'object' || Array.isArray(db.mensagens)) db.mensagens = {};
    Object.keys(MODELOS_PADRAO).forEach(k => {
      if (typeof db.mensagens[k] !== 'string') db.mensagens[k] = MODELOS_PADRAO[k];
    });
    return db.mensagens;
  }

  function init() {
    const stored = localStorage.getItem('emprestimos_db');
    let corrompido = false;
    let dados;
    try {
      dados = stored ? JSON.parse(stored) : JSON.parse(JSON.stringify(DEFAULT_DB));
    } catch (e) {
      // Dado corrompido não pode deixar o app em branco: segue com banco vazio
      // e avisa, sem apagar o que está guardado até o usuário agir.
      dados = JSON.parse(JSON.stringify(DEFAULT_DB));
      corrompido = true;
    }

    db = normalizarDb(dados);

    // Sem backend, a única hora em que o app existe é quando está aberto: é aqui
    // que as cobranças de assinatura já vencidas são criadas (inclusive as que
    // venceram enquanto o app estava fechado).
    const cobrancasNovas = gerarCobrancasAssinatura();

    setupNav();
    navigateTo('dashboard');
    observarTabelas();

    // Se o envio de ontem falhou (ou o app ficou fechado), tenta de novo ao abrir.
    setTimeout(() => { enviarBackupAutomatico().catch(() => { /* fica no estado */ }); }, 4000);

    if (corrompido) {
      toast('Os dados salvos neste navegador estão corrompidos. Restaure um backup.', 'danger');
    } else if (cobrancasNovas) {
      toast(`${cobrancasNovas} cobrança(s) de assinatura gerada(s).`, 'success');
    }
  }

  // No celular as tabelas viram cartões (ver style.css) e cada célula precisa
  // do nome da coluna. O CSS não consegue ler o <th>, então copiamos o texto
  // para data-label em toda tabela que aparecer, inclusive dentro de modais.
  function rotularTabelas() {
    document.querySelectorAll('table.table').forEach((tabela) => {
      const cabecalhos = Array.from(tabela.querySelectorAll('thead th')).map((th) => th.textContent.trim());
      tabela.querySelectorAll('tbody tr').forEach((linha) => {
        Array.from(linha.children).forEach((celula, i) => {
          if (celula.hasAttribute('colspan') || !cabecalhos[i]) return;
          if (celula.getAttribute('data-label') !== cabecalhos[i]) {
            celula.setAttribute('data-label', cabecalhos[i]);
          }
        });
      });
    });
  }

  function observarTabelas() {
    rotularTabelas();
    if (typeof MutationObserver === 'undefined') return;
    let agendado = false;
    new MutationObserver(() => {
      if (agendado) return;
      agendado = true;
      setTimeout(() => { agendado = false; rotularTabelas(); }, 0);
    }).observe(document.body, { childList: true, subtree: true });
  }

  // Garante o formato mínimo do banco e impede que novos IDs colidam com os
  // já existentes (backup antigo sem _seq, ou _seq menor que o maior id).
  function normalizarDb(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Formato de backup inválido.');
    }
    if (!data._seq) data._seq = { devedores: 0, emprestimos: 0, assinaturas: 0, lixeira: 0 };
    if (!Array.isArray(data.devedores)) data.devedores = [];
    if (!Array.isArray(data.emprestimos)) data.emprestimos = [];
    // Backups antigos não têm assinaturas: a lista nasce vazia sem migração.
    if (!Array.isArray(data.assinaturas)) data.assinaturas = [];
    // Frequência antiga era a string semanal|quinzenal|mensal|bimestral|anual;
    // vira { n, unidade } na leitura, então backup antigo abre sem migração.
    data.assinaturas.forEach(a => {
      if (a && typeof a === 'object') a.frequencia = normalizarFrequencia(a.frequencia);
    });
    // Histórico de eventos: backup antigo abre com a linha do tempo vazia.
    if (!Array.isArray(data.eventos)) data.eventos = [];
    // Lixeira: exclusões dos últimos dias, restauráveis. O que passou do prazo
    // é descartado na leitura, então não precisa de rotina de limpeza.
    if (!Array.isArray(data.lixeira)) data.lixeira = [];
    const limiteLixeira = Date.now() - LIXEIRA_DIAS * 86400000;
    data.lixeira = data.lixeira.filter(x => x && typeof x.ts === 'number' && x.ts >= limiteLixeira
      && x.item && (x.tipo === 'devedor' || x.tipo === 'emprestimo'));
    // Modelos de mensagem: backup antigo (ou campo faltando) abre com o padrão.
    if (!data.mensagens || typeof data.mensagens !== 'object' || Array.isArray(data.mensagens)) data.mensagens = {};
    Object.keys(MODELOS_PADRAO).forEach(k => {
      if (typeof data.mensagens[k] !== 'string') data.mensagens[k] = MODELOS_PADRAO[k];
    });

    const maiorId = lista => lista.reduce((maior, item) => Math.max(maior, Number(item && item.id) || 0), 0);
    data._seq.devedores = Math.max(Number(data._seq.devedores) || 0, maiorId(data.devedores));
    data._seq.emprestimos = Math.max(Number(data._seq.emprestimos) || 0, maiorId(data.emprestimos));
    data._seq.assinaturas = Math.max(Number(data._seq.assinaturas) || 0, maiorId(data.assinaturas));
    data._seq.lixeira = Math.max(Number(data._seq.lixeira) || 0, maiorId(data.lixeira));
    return data;
  }

  // ============================================================
  // Histórico de eventos (linha do tempo)
  // ============================================================
  // Diferente das "versões anteriores" (que guardam o banco inteiro, 8 estados),
  // aqui fica um registro append-only do que aconteceu — é o que responde
  // "quando ele pagou a 3ª parcela?" e a base para relatórios e fluxo de caixa.
  const EVENTOS_MAX = 2000;

  const TIPOS_EVENTO = {
    devedor_criado: 'Devedor criado',
    devedor_editado: 'Devedor editado',
    devedor_excluido: 'Devedor excluído',
    emprestimo_criado: 'Empréstimo criado',
    emprestimo_editado: 'Empréstimo editado',
    emprestimo_excluido: 'Empréstimo excluído',
    pagamento: 'Pagamento',
    pagamento_parcial: 'Pagamento parcial',
    pagamento_desfeito: 'Pagamento desfeito',
    assinatura_criada: 'Assinatura criada',
    assinatura_editada: 'Assinatura editada',
    assinatura_excluida: 'Assinatura excluída',
    devedor_restaurado: 'Devedor restaurado',
    emprestimo_restaurado: 'Empréstimo restaurado',
    parcela_baixada: 'Baixa na parcela',
    parcela_reaberta: 'Baixa desfeita',
    acordo: 'Acordo com desconto',
    cobranca_gerada: 'Cobrança gerada',
    backup_restaurado: 'Backup restaurado'
  };

  function rotuloEvento(tipo) {
    return TIPOS_EVENTO[tipo] || tipo;
  }

  function registrarEvento(tipo, info = {}) {
    if (!db) return;
    if (!Array.isArray(db.eventos)) db.eventos = [];
    db.eventos.push({
      ts: Date.now(),
      tipo,
      devedor_id: info.devedor_id === undefined ? null : info.devedor_id,
      emprestimo_id: info.emprestimo_id === undefined ? null : info.emprestimo_id,
      detalhe: info.detalhe || ''
    });
    // Teto: o histórico não pode crescer para sempre no localStorage.
    if (db.eventos.length > EVENTOS_MAX) db.eventos = db.eventos.slice(-EVENTOS_MAX);
  }

  // Dias de calendário entre o vencimento e hoje (0 = não atrasado).
  function diasDeAtraso(due) {
    const hoje = todayStr();
    if (!due || due >= hoje) return 0;
    const [a1, m1, d1] = due.split('-').map(Number);
    const [a2, m2, d2] = hoje.split('-').map(Number);
    return Math.max(0, Math.round((new Date(a2, m2 - 1, d2) - new Date(a1, m1 - 1, d1)) / 86400000));
  }

  function save() {
    const anteriores = localStorage.getItem('emprestimos_db');
    const atuais = JSON.stringify(db);
    if (anteriores && anteriores !== atuais) guardarSnapshot(anteriores);
    localStorage.setItem('emprestimos_db', atuais);
    agendarBackupAutomatico();
  }

  function lerSnapshots() {
    try {
      const lista = JSON.parse(localStorage.getItem(SNAPSHOT_KEY));
      return Array.isArray(lista)
        ? lista.filter(s => s && typeof s.ts === 'number' && typeof s.dados === 'string')
        : [];
    } catch (e) {
      return [];
    }
  }

  function gravarSnapshots(lista) {
    try {
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(lista));
      return true;
    } catch (e) {
      // Sem espaço: perder as versões automáticas é melhor do que impedir o save.
      try { localStorage.removeItem(SNAPSHOT_KEY); } catch (e2) { /* ignora */ }
      return false;
    }
  }

  function guardarSnapshot(dadosAnteriores) {
    if (!dadosAnteriores) return;
    const lista = lerSnapshots();
    // Salvar duas vezes sem mudança não pode gastar uma das vagas.
    if (lista.length && lista[lista.length - 1].dados === dadosAnteriores) return;
    lista.push({ ts: Date.now(), dados: dadosAnteriores });
    gravarSnapshots(lista.slice(-SNAPSHOT_MAX));
  }

  function fmtDataHora(ts) {
    const d = new Date(ts);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function resumirSnapshot(snap) {
    try {
      const dados = JSON.parse(snap.dados);
      return {
        devedores: (dados.devedores || []).length,
        emprestimos: (dados.emprestimos || []).length
      };
    } catch (e) {
      return { devedores: '?', emprestimos: '?' };
    }
  }

  function restaurarSnapshot(ts) {
    const snap = lerSnapshots().find(s => s.ts === ts);
    if (!snap) {
      toast('Versão não encontrada.', 'danger');
      return;
    }

    let dados;
    try {
      dados = normalizarDb(JSON.parse(snap.dados));
    } catch (e) {
      toast('Essa versão está corrompida e não pode ser restaurada.', 'danger');
      return;
    }

    if (!confirm(`Restaurar a versão de ${fmtDataHora(ts)}?\n\nOs dados atuais serão substituídos e ficam guardados como versão anterior.`)) return;

    db = dados;
    registrarEvento('backup_restaurado', { detalhe: `Versão automática de ${fmtDataHora(ts)}` });
    save();
    toast('Versão restaurada.', 'success');
    navigateTo('dashboard');
  }

  // Dias de calendário desde um instante (0 = hoje), ou null se não houver.
  function diasDesde(ts) {
    if (!ts) return null;
    const antes = new Date(ts);
    antes.setHours(0, 0, 0, 0);
    const hoje = new Date();
    hoje.setHours(0, 0, 0, 0);
    return Math.max(0, Math.round((hoje - antes) / 86400000));
  }

  // Idade do último backup em arquivo (dias de calendário), ou null se nunca houve.
  function diasDesdeBackup() {
    const ts = Number(localStorage.getItem(BACKUP_KEY));
    return ts ? diasDesde(ts) : null;
  }

  function textoBackup(dias) {
    if (dias === null) return 'nunca';
    if (dias === 0) return 'hoje';
    if (dias === 1) return 'ontem';
    return `há ${dias} dias`;
  }

  function nextId(entity) {
    db._seq[entity] = (db._seq[entity] || 0) + 1;
    return db._seq[entity];
  }

  function fmtBRL(v) {
    return (v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  // Texto do usuário (nome, descrição, e-mail...) antes de entrar em HTML:
  // sem isso um nome com " quebra o value="..." do formulário e um nome com
  // <vira tag> é interpretado como HTML em vez de aparecer na tela.
  // Escapar na exibição, nunca no dado guardado — o backup continua o original.
  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtDate(d) {
    if (!d) return '—';
    const parts = d.split('-');
    return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : d;
  }

  function todayStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function monthStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    return `${y}-${m}`;
  }

  function monthLabel(m) {
    const [y, mo] = m.split('-');
    const months = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
    return months[parseInt(mo, 10) - 1] + '/' + y;
  }

  // Soma meses mantendo o dia, mas sem criar data inexistente:
  // 31/01 -> 28/02 (ou 29 em ano bissexto) -> 31/03.
  function addMonthsToDate(dateStr, offset) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const base = new Date(y, (m - 1) + offset, 1);
    const ultimoDia = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
    const dia = Math.min(d, ultimoDia);
    return `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
  }

  // "A semana" em data local — toISOString() converte para UTC e, à noite no
  // Brasil, adianta um dia a janela de 7 dias.
  function dateStrPlusDays(dias) {
    const d = new Date();
    d.setDate(d.getDate() + dias);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  // Nome do arquivo de backup: DDMMAAAA_emp_bck.json (ex.: 27112026_emp_bck.json).
  // Curto de propósito — o chat do Telegram no celular corta nomes longos.
  function nomeArquivoBackup(dataIso) {
    const [y, m, d] = (dataIso || todayStr()).split('-');
    return `${d}${m}${y}_emp_bck.json`;
  }

  function getDevedor(id) {
    return db.devedores.find(d => d.id === id);
  }

  function getEmprestimo(id) {
    return db.emprestimos.find(e => e.id === id);
  }

  // ------------------------------------------------------------
  // Pagamento parcial: cada parcela guarda a lista de recebimentos
  // ({ts, centavos}) e `pago`/`paid_date` passam a ser derivados dela.
  // Backup antigo (parcela com pago:true e sem `pagamentos`) continua valendo
  // como pagamento integral — por isso não há migração em normalizarDb.
  // ------------------------------------------------------------
  function recebidoCentavos(p) {
    if (!p) return 0;
    if (Array.isArray(p.pagamentos) && p.pagamentos.length) {
      return p.pagamentos.reduce((s, x) => s + (Number(x && x.centavos) || 0), 0);
    }
    return p.pago ? Math.round((Number(p.amount) || 0) * 100) : 0;
  }

  // Parcela "baixada" = o dono decidiu não cobrar mais aquele valor (acordo,
  // perdão, empréstimo que mudou de tamanho). Não é pagamento: não entra como
  // recebido, não fica em aberto e sai de Cobranças, dashboard e calendário.
  function parcelaBaixada(p) {
    return !!(p && p.baixada);
  }

  // O que a baixa perdoou: o que faltava na parcela (o já recebido continua).
  function baixaCentavos(p) {
    if (!parcelaBaixada(p)) return 0;
    const total = Math.round((Number(p && p.amount) || 0) * 100);
    return Math.max(0, total - recebidoCentavos(p));
  }

  // Acordo: parcela encerrada por valor menor — `desconto` guarda o que foi
  // perdoado ({ts, centavos}). Não é pagamento nem baixa: a parcela fica
  // quitada, sai das Cobranças e o valor perdoado para de contar como dívida.
  function descontoCentavos(p) {
    if (!p || !p.desconto) return 0;
    return Math.max(0, Math.round(Number(p.desconto.centavos) || 0));
  }

  // Tudo que deixou de ser cobrado numa parcela (baixa + desconto de acordo).
  function perdoadoCentavos(p) {
    return baixaCentavos(p) + descontoCentavos(p);
  }

  function faltaCentavos(p) {
    // Baixada não tem falta: não é cobrada nem quitada — some dos totais.
    if (parcelaBaixada(p)) return 0;
    const total = Math.round((Number(p && p.amount) || 0) * 100);
    return Math.max(0, total - recebidoCentavos(p) - descontoCentavos(p));
  }

  function parcelaQuitada(p) {
    return faltaCentavos(p) === 0;
  }

  // Recalcula os campos derivados. Chamar sempre depois de mexer em pagamentos.
  function sincronizarParcela(p) {
    const lista = Array.isArray(p.pagamentos) ? p.pagamentos : [];
    const ultimo = lista[lista.length - 1];
    p.pago = parcelaQuitada(p) && recebidoCentavos(p) > 0;
    p.paid_date = p.pago
      ? (ultimo ? isoDeTs(ultimo.ts) : (p.paid_date || todayStr()))
      : null;
  }

  function isoDeTs(ts) {
    const d = new Date(Number(ts) || Date.now());
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  // Data escolhida no formulário (YYYY-MM-DD) → timestamp ao meio-dia local.
  // O meio-dia evita que o fuso empurre o dia para frente ou para trás, e o
  // recibo/`paid_date` leem esse ts com isoDeTs, então a data escolhida é a
  // que aparece em todo lugar.
  function dataIsoValida(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
    const [y, m, d] = String(s).split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }

  function tsDeDataIso(dataIso) {
    if (!dataIsoValida(dataIso)) return Date.now();
    const [y, m, d] = String(dataIso).split('-').map(Number);
    return new Date(y, m - 1, d, 12, 0, 0, 0).getTime();
  }

  function getParcelasAbertas(emprestimo) {
    return (emprestimo.parcelas || []).filter(p => !parcelaQuitada(p));
  }

  function getVencimentoEmTexto(parcela) {
    if (!parcela.due_date) return '—';
    const [y, m, d] = parcela.due_date.split('-');
    const months = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
    return `${parseInt(d,10)} ${months[parseInt(m,10)-1]}/${y}`;
  }

  function getStatusEmprestimo(emprestimo) {
    const parcelas = emprestimo.parcelas || [];
    if (!parcelas.length) return 'Sem parcelas';
    const todasPagas = parcelas.every(parcelaQuitada);
    if (todasPagas) return 'Quitado';
    const temVencida = parcelas.some(p => !parcelaQuitada(p) && p.due_date < todayStr());
    if (temVencida) return 'Atrasado';
    return 'Em aberto';
  }

  function getDevedorBalance(devedorId) {
    const emprestimos = db.emprestimos.filter(e => e.devedor_id === devedorId);
    let emprestado = 0;
    let recebido = 0;
    let baixado = 0;
    emprestimos.forEach(e => {
      emprestado += e.total || 0;
      (e.parcelas || []).forEach(p => {
        recebido += recebidoCentavos(p) / 100;
        baixado += perdoadoCentavos(p) / 100;
      });
    });
    return { emprestado, recebido, baixado, aberto: emprestado - recebido - baixado };
  }

  // Mensagens para cobrança: montadas a partir dos modelos editáveis.
  function getCobrancasMensagem(parcela, emprestimoId) {
    const emprestimo = getEmprestimo(emprestimoId);
    const devedor = emprestimo ? getDevedor(emprestimo.devedor_id) : null;
    const modelos = getModelos();
    // fmtBRL usa espaço não separável (NBSP) depois do "R$"; normalizar evita
    // coisas como "Parcela de R$ R$ 100,00" no texto enviado.
    // Parcela com pagamento parcial cobra o que ainda falta, não o valor cheio.
    const falta = faltaCentavos(parcela) / 100;
    const valor = fmtBRL(falta || parcela.amount).replace(/\u00a0/g, ' ');
    const vencimento = getVencimentoEmTexto(parcela);
    const aberto = (emprestimo && emprestimo.parcelas ? emprestimo.parcelas : [])
      .reduce((s, x) => s + faltaCentavos(x) / 100, 0);

    const vars = {
      nome: devedor ? devedor.nome : '',
      valor,
      vencimento,
      data: vencimento,
      parcela: `${parcela.numero}ª`,
      descricao: emprestimo && emprestimo.descricao ? emprestimo.descricao : 'empréstimo',
      saldo: fmtBRL(aberto).replace(/\u00a0/g, ' ')
    };

    return {
      whats: aplicarModelo(modelos.cobrancaWhats, vars),
      email: {
        subject: aplicarModelo(modelos.cobrancaAssunto, vars),
        body: aplicarModelo(modelos.cobrancaEmail, vars)
      }
    };
  }

  // ============================================================
  // Navegação e renderização
  // ============================================================

  function setupNav() {
    document.querySelectorAll('[data-page]').forEach(link => {
      link.addEventListener('click', e => {
        e.preventDefault();
        navigateTo(link.getAttribute('data-page'));
      });
    });
  }

  function navigateTo(page) {
    document.querySelectorAll('.page-content').forEach(el => {
      el.classList.toggle('active', el.id === 'page-' + page);
    });
    document.querySelectorAll('[data-page]').forEach(l => l.classList.toggle('active', l.getAttribute('data-page') === page));

    switch (page) {
      case 'dashboard': renderDashboard(); break;
      case 'devedores': renderDevedores(); break;
      case 'emprestimos': renderEmprestimos(); break;
      case 'cobrancas': renderCobrancas(); break;
      case 'historico': renderHistorico(); break;
      case 'backup': renderBackup(); break;
    }
  }

  // ============================================================
  // Dashboard
  // ============================================================

  function renderDashboard() {
    const el = document.getElementById('page-dashboard');
    if (!el) return;

    const totalEmprestado = db.emprestimos.reduce((s, e) => s + (e.total || 0), 0);
    const totalRecebido = db.emprestimos.reduce((s, e) => s + (e.parcelas || []).reduce((a, p) => a + recebidoCentavos(p) / 100, 0), 0);
    // Parcela baixada ou perdoada em acordo não é recebida nem está em aberto.
    const totalBaixado = db.emprestimos.reduce((s, e) => s + (e.parcelas || []).reduce((a, p) => a + perdoadoCentavos(p) / 100, 0), 0);
    const totalAberto = totalEmprestado - totalRecebido - totalBaixado;

    const vencidas = db.emprestimos.reduce((s, e) => {
      return s + (e.parcelas || []).filter(p => !parcelaQuitada(p) && (p.due_date < todayStr())).length;
    }, 0);

    const proximosVencimentos = db.emprestimos.reduce((s, e) => {
      return s + (e.parcelas || []).filter(p => !parcelaQuitada(p) && p.due_date === todayStr()).length;
    }, 0);

    const vencimentoSemana = db.emprestimos.reduce((s, e) => {
      const semanaLimite = dateStrPlusDays(7);
      return s + (e.parcelas || []).filter(p => !parcelaQuitada(p) && p.due_date >= todayStr() && p.due_date <= semanaLimite).length;
    }, 0);

    const diasBackup = diasDesdeBackup();
    const backupVelho = diasBackup === null || diasBackup >= 30;
    const backupClasse = diasBackup === null
      ? 'stat-danger'
      : (diasBackup < 7 ? 'stat-success' : (diasBackup < 30 ? 'stat-warning' : 'stat-danger'));
    const backupAuto = statusBackupAuto();

    el.innerHTML = `
      <h2 class="dashboard-title">Dashboard</h2>
      ${backupVelho ? `
        <div class="alert alert-warning d-flex flex-wrap align-items-center justify-content-between gap-2">
          <div>
            <i class="bi bi-exclamation-triangle-fill me-2"></i>
            ${diasBackup === null
              ? 'Você ainda não baixou nenhum backup.'
              : `Seu último backup foi ${textoBackup(diasBackup)}.`}
            As versões automáticas ficam neste navegador — se os dados do site forem apagados, elas vão junto.
          </div>
          <button class="btn btn-sm btn-outline" onclick="App.navigateTo('backup')">Ir para Backup</button>
        </div>
      ` : ''}
      <div class="row g-3">
        <div class="col-md-4">
          <div class="stat-card stat-info">
            <div class="stat-label">Total Emprestado</div>
            <div class="stat-value">${fmtBRL(totalEmprestado)}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card stat-success">
            <div class="stat-label">Total Recebido</div>
            <div class="stat-value">${fmtBRL(totalRecebido)}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card ${totalAberto > 0 ? 'stat-danger' : 'stat-success'}">
            <div class="stat-label">Total Aberto</div>
            <div class="stat-value">${fmtBRL(totalAberto)}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card stat-warning">
            <div class="stat-label">Vencidas</div>
            <div class="stat-value">${vencidas}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card stat-danger">
            <div class="stat-label">Hoje</div>
            <div class="stat-value">${proximosVencimentos}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card stat-warning">
            <div class="stat-label">Esta semana</div>
            <div class="stat-value">${vencimentoSemana}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card ${backupClasse}">
            <div class="stat-label">Último backup</div>
            <div class="stat-value">${textoBackup(diasBackup)}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card ${backupAuto.classe}">
            <div class="stat-label">Backup automático</div>
            <div class="stat-value">${backupAuto.texto}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card stat-info">
            <div class="stat-label">Assinaturas / mês</div>
            <div class="stat-value" style="font-size:1.05rem;">${fmtBRL(valorMensalAssinaturas())}</div>
          </div>
        </div>
      </div>
      ${previsaoRecebimentoHtml()}
      ${ultimosEventosHtml()}
      <div class="mt-4">
        <h4 class="mb-3">Vencimentos em aberto</h4>
        <div class="table-container">
          <table class="table">
            <thead>
              <tr>
                <th>Devedor</th>
                <th>Empréstimo</th>
                <th>Parcela</th>
                <th>Valor</th>
                <th>Vencimento</th>
                <th>Situação</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              ${getProximosVencimentos().slice(0, 10).map(p => {
                const devedor = getDevedor(p.devedor_id);
                const emprestimo = getEmprestimo(p.emprestimo_id);
                const statusClass = p.due_date < todayStr() ? 'badge-atrasado' : (p.due_date === todayStr() ? 'badge-pendente' : 'badge-avencer');
                const statusText = p.due_date < todayStr() ? 'Atrasado' : (p.due_date === todayStr() ? 'Hoje' : 'A vencer');
                return `
                  <tr>
                    <td>${devedor ? esc(devedor.nome) : '—'}</td>
                    <td>${emprestimo ? esc(emprestimo.descricao) : '—'}</td>
                    <td>${p.numero}ª</td>
                    <td class="text-success">${fmtBRL(p.falta)}${p.recebido > 0 ? `<br><span class="badge badge-avencer">Parcial ${fmtBRL(p.recebido)} de ${fmtBRL(p.amount)}</span>` : ''}</td>
                    <td>${getVencimentoEmTexto(p)}</td>
                    <td><span class="badge ${statusClass}">${statusText}</span></td>
                    <td>
                      <button class="btn btn-sm btn-outline" onclick="App.registrarPagamento(${p.emprestimo_id}, ${p.numero})" title="Registrar pagamento">
                        <i class="bi bi-check-lg me-1"></i>Pago
                      </button>
                      <button class="btn btn-sm btn-outline" onclick="App.abrirCobranca(${p.emprestimo_id}, ${p.numero})" title="Lembrete">
                        <i class="bi bi-chat-dots-fill me-1"></i>Lembrete
                      </button>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function getProximosVencimentos() {
    // Inclui atrasadas: numa cobrança, o que já venceu é o mais urgente,
    // e a ordenação por data as deixa em cima.
    const result = [];
    db.emprestimos.forEach(e => {
      (e.parcelas || []).forEach(p => {
        if (!parcelaQuitada(p)) {
          result.push({
            emprestimo_id: e.id,
            devedor_id: e.devedor_id,
            numero: p.numero,
            amount: p.amount,
            recebido: recebidoCentavos(p) / 100,
            falta: faltaCentavos(p) / 100,
            due_date: p.due_date,
            sortKey: p.due_date
          });
        }
      });
    });
    result.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
    return result;
  }

  // Fluxo de caixa: cada parcela cai no mês do próprio VENCIMENTO (nunca no mês
  // em que o dinheiro caiu), partida em três colunas que não se repetem:
  //  - Previsto: ainda não venceu e não foi recebido;
  //  - Recebido: o que já entrou dessa parcela;
  //  - Atrasados: já venceu e ainda não foi recebido.
  // A linha "Em atraso" junta os vencimentos ANTERIORES ao mês atual, senão
  // eles não apareceriam em nenhuma linha da janela.
  //
  // Recebido contado pelo mês do vencimento (e não pela data do dinheiro), que
  // é o que casa com a coluna. Parcela antiga, paga antes dos recebimentos
  // parciais e sem `pagamentos`, conta pelo valor cheio (`recebidoCentavos`).
  function recebidoNoMes(mes) {
    const alvo = mes || monthStr();
    let centavos = 0;
    db.emprestimos.forEach(e => (e.parcelas || []).forEach(p => {
      if (String(p.due_date || '').slice(0, 7) === alvo) centavos += recebidoCentavos(p);
    }));
    return centavos;
  }

  function previsaoRecebimento() {
    const hoje = todayStr();
    const mesAtual = monthStr();
    const meses = [];
    for (let i = 0; i < MESES_PREVISAO; i++) {
      meses.push(addMonthsToDate(mesAtual + '-01', i).slice(0, 7));
    }

    const linhas = [{ chave: 'atraso', label: 'Em atraso', atraso: true, previsto: 0, recebido: 0, atrasados: 0 }]
      .concat(meses.map(m => ({
        chave: m,
        label: monthLabel(m),
        atraso: false,
        atual: m === mesAtual,
        previsto: 0,
        recebido: 0,
        atrasados: 0
      })));
    const porChave = {};
    linhas.forEach(l => { porChave[l.chave] = l; });

    let fora = 0;
    db.emprestimos.forEach(e => (e.parcelas || []).forEach(p => {
      const mes = String(p.due_date || '').slice(0, 7);
      const linha = porChave[mes] || porChave['atraso'];
      const recebido = recebidoCentavos(p) / 100;
      const falta = faltaCentavos(p) / 100;
      if (recebido > 0) linha.recebido += recebido;
      if (falta <= 0) return;
      if ((p.due_date || '') < hoje) linha.atrasados += falta;
      else if (porChave[mes]) linha.previsto += falta;
      // Vencimento além da janela mostrada: entra só no aviso de rodapé.
      else fora += falta;
    }));

    const soma = (campo) => linhas.reduce((s, l) => s + l[campo], 0);
    const linhaDe = (m) => porChave[m] || { previsto: 0, recebido: 0, atrasados: 0 };

    return {
      linhas,
      totalPrevisto: soma('previsto'),
      totalRecebido: soma('recebido'),
      totalAtrasados: soma('atrasados'),
      fora,
      ultimoMes: meses[meses.length - 1],
      atraso: soma('atrasados'),
      esteMes: linhaDe(mesAtual).previsto + linhaDe(mesAtual).atrasados,
      proximoMes: linhaDe(meses[1]).previsto,
      recebidoEsteMes: recebidoNoMes(mesAtual)
    };
  }

  function previsaoRecebimentoHtml() {
    const prev = previsaoRecebimento();

    if (prev.totalPrevisto <= 0 && prev.totalAtrasados <= 0 && prev.fora <= 0) {
      return `
        <div class="mt-4">
          <h4 class="mb-3">Previsão de recebimento</h4>
          <p class="text-muted mb-0">Nenhuma parcela em aberto — não há o que prever.${prev.recebidoEsteMes > 0 ? ` Recebido este mês: ${fmtBRL(prev.recebidoEsteMes / 100)}.` : ''}</p>
        </div>
      `;
    }

    const mesLabelAtual = (prev.linhas.find(l => l.atual) || {}).label || '';
    const linhasHtml = prev.linhas
      .filter(l => l.atraso ? (l.atrasados > 0 || l.recebido > 0) : true)
      .map(l => `
        <tr class="${l.atual ? 'table-active' : ''}">
          <td><strong>${l.atraso ? l.label : (l.atual ? `${l.label} (este mês)` : l.label)}</strong></td>
          <td>${l.atraso ? '—' : fmtBRL(l.previsto)}</td>
          <td>${fmtBRL(l.recebido)}</td>
          <td>${fmtBRL(l.atrasados)}</td>
        </tr>
      `).join('');

    return `
      <div class="mt-4">
        <h4 class="mb-3">Previsão de recebimento</h4>
        <div class="row g-3 mb-3">
          <div class="col-md-3">
            <div class="stat-card stat-warning">
              <div class="stat-label">Em atraso</div>
              <div class="stat-value">${fmtBRL(prev.atraso)}</div>
            </div>
          </div>
          <div class="col-md-3">
            <div class="stat-card stat-success">
              <div class="stat-label">Falta receber este mês</div>
              <div class="stat-value">${fmtBRL(prev.esteMes)}</div>
            </div>
          </div>
          <div class="col-md-3">
            <div class="stat-card stat-info">
              <div class="stat-label">Próximo mês</div>
              <div class="stat-value">${fmtBRL(prev.proximoMes)}</div>
            </div>
          </div>
          <div class="col-md-3">
            <div class="stat-card stat-success">
              <div class="stat-label">Recebido em ${mesLabelAtual}</div>
              <div class="stat-value">${fmtBRL(prev.recebidoEsteMes / 100)}</div>
            </div>
          </div>
        </div>
        <div class="table-container">
          <table class="table">
            <thead>
              <tr>
                <th>Mês</th>
                <th>Previsto</th>
                <th>Recebido</th>
                <th>Atrasados</th>
              </tr>
            </thead>
            <tbody>
              ${linhasHtml}
              <tr>
                <td><strong>Total</strong></td>
                <td><strong>${fmtBRL(prev.totalPrevisto)}</strong></td>
                <td><strong>${fmtBRL(prev.totalRecebido)}</strong></td>
                <td><strong>${fmtBRL(prev.totalAtrasados)}</strong></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="text-muted small mt-2 mb-0">
          Cada parcela cai no mês do próprio vencimento, em uma coluna só: <strong>Previsto</strong> é o que ainda vai vencer e não foi recebido,
          <strong>Recebido</strong> é o que já entrou (contado pelo vencimento, não pela data do dinheiro) e <strong>Atrasados</strong> é o que já venceu e não foi recebido.
          Numa parcela parcial, o que entrou fica em Recebido e o que falta na outra coluna.
          A linha <strong>Em atraso</strong> reúne os vencimentos anteriores a ${mesLabelAtual}.
          ${prev.fora > 0 ? `Fora da previsão: ${fmtBRL(prev.fora)} vencendo depois de ${monthLabel(prev.ultimoMes)}.` : ''}
        </p>
      </div>
    `;
  }

  // ============================================================
  // Devedores
  // ============================================================

  function renderDevedores() {
    const el = document.getElementById('page-devedores');
    if (!el) return;

    const campoAntes = el.querySelector('#filtroNome');
    const filtro = (campoAntes?.value || '').toLowerCase().trim();
    // O render recria o input; guarda foco e cursor para não fechar o teclado
    // nem perder a posição a cada letra digitada.
    const tinhaFoco = !!campoAntes && document.activeElement === campoAntes;
    const cursor = campoAntes ? campoAntes.selectionStart : null;
    const valorCampo = campoAntes ? campoAntes.value : '';

    const lista = db.devedores.filter(d => !filtro || (d.nome || '').toLowerCase().includes(filtro));

    const rows = lista.map(d => {
      const balance = getDevedorBalance(d.id);
      return `
        <tr>
          <td><strong>${esc(d.nome || '—')}</strong></td>
          <td>${esc(d.telefone || '—')}</td>
          <td>${esc(d.whatsapp || '—')}</td>
          <td>${esc(d.email || '—')}</td>
          <td>
            <span class="badge ${balance.aberto > 0 ? 'badge-atrasado' : 'badge-pago'}">${balance.aberto > 0 ? 'Devendo' : 'Quitado'}</span>
          </td>
          <td>${fmtBRL(balance.aberto)}</td>
          <td>
            <button class="btn btn-sm btn-outline" onclick="App.abrirEmprestimo(${d.id})" title="Novo empréstimo">
              <i class="bi bi-plus-lg me-1"></i>Empréstimo
            </button>
            <button class="btn btn-sm btn-outline" onclick="App.visualizarDevedor(${d.id})" title="Visualizar">
              <i class="bi bi-eye me-1"></i>
            </button>
            <button class="btn btn-sm btn-outline" onclick="App.editarDevedor(${d.id})" title="Editar">
              <i class="bi bi-pencil me-1"></i>
            </button>
            <button class="btn btn-sm btn-outline" onclick="App.excluirDevedor(${d.id})" title="Excluir">
              <i class="bi bi-trash me-1"></i>
            </button>
          </td>
        </tr>
      `;
    }).join('');

    el.innerHTML = `
      <h2 class="mb-3">Devedores</h2>
      <div class="table-container">
        <div class="busca">
          <input type="text" id="filtroNome" class="form-control" placeholder="Buscar por nome..." oninput="App.renderDevedores()">
        </div>
        <table class="table mt-3">
          <thead>
            <tr>
              <th>Nome</th>
              <th>Telefone</th>
              <th>WhatsApp</th>
              <th>Email</th>
              <th>Situação</th>
              <th>Total Devendo</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody>
            ${rows || '<tr><td colspan="7" class="text-center">Nenhum devedor cadastrado.</td></tr>'}
          </tbody>
        </table>
        <button class="btn btn-primary mt-2" onclick="App.abrirDevedor()">
          <i class="bi bi-plus-lg me-1"></i>Novo Devedor
        </button>
      </div>
    `;

    const campoDepois = el.querySelector('#filtroNome');
    if (campoDepois) {
      campoDepois.value = valorCampo;
      if (tinhaFoco) {
        campoDepois.focus();
        if (cursor !== null) campoDepois.setSelectionRange(cursor, cursor);
      }
    }
  }

  function abrirDevedor() {
    const body = `
      <form id="formDevedor">
        <div class="form-group">
          <label for="devedorNome">Nome *</label>
          <input type="text" id="devedorNome" class="form-control" required>
        </div>
        <div class="form-group">
          <label for="devedorTelefone">Telefone</label>
          <input type="text" id="devedorTelefone" class="form-control">
        </div>
        <div class="form-group">
          <label for="devedorWhatsapp">WhatsApp</label>
          <input type="text" id="devedorWhatsapp" class="form-control">
        </div>
        <div class="form-group">
          <label for="devedorEmail">Email</label>
          <input type="email" id="devedorEmail" class="form-control">
        </div>
      </form>
    `;
    const buttons = [
      { label: 'Salvar', class: 'btn-primary', onclick: 'App.salvarDevedor(null)' },
      { label: 'Cancelar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ];
    showModal('Novo Devedor', body, buttons);
  }

  function visualizarDevedor(id) {
    const d = getDevedor(id);
    if (!d) return;

    const balance = getDevedorBalance(id);
    const emprestimos = db.emprestimos.filter(e => e.devedor_id === id);

    const body = `
      <dl class="row mb-0">
        <dt class="col-sm-4">Nome</dt>
        <dd class="col-sm-8">${esc(d.nome)}</dd>
        <dt class="col-sm-4">Telefone</dt>
        <dd class="col-sm-8">${esc(d.telefone || '—')}</dd>
        <dt class="col-sm-4">WhatsApp</dt>
        <dd class="col-sm-8">${esc(d.whatsapp || '—')}</dd>
        <dt class="col-sm-4">Email</dt>
        <dd class="col-sm-8">${esc(d.email || '—')}</dd>
        <dt class="col-sm-4">Total emprestado</dt>
        <dd class="col-sm-8">${fmtBRL(balance.emprestado)}</dd>
        <dt class="col-sm-4">Total recebido</dt>
        <dd class="col-sm-8">${fmtBRL(balance.recebido)}</dd>
        <dt class="col-sm-4">Total aberto</dt>
        <dd class="col-sm-8">${fmtBRL(balance.aberto)}</dd>
        ${balance.baixado > 0 ? `
          <dt class="col-sm-4">Perdoado</dt>
          <dd class="col-sm-8">${fmtBRL(balance.baixado)}</dd>
        ` : ''}
      </dl>
      <h5 class="mt-4">Empréstimos</h5>
      <table class="table mt-2">
        <thead>
          <tr>
            <th>Descrição</th>
            <th>Data</th>
            <th>Total</th>
            <th>Situação</th>
            <th>Ações</th>
          </tr>
        </thead>
        <tbody>
          ${emprestimos.map(e => `
            <tr>
              <td>${esc(e.descricao || '—')}</td>
              <td>${fmtDate(e.data)}</td>
              <td>${fmtBRL(e.total)}</td>
              <td><span class="badge ${getStatusEmprestimo(e) === 'Quitado' ? 'badge-pago' : (getStatusEmprestimo(e) === 'Atrasado' ? 'badge-atrasado' : 'badge-pendente')}">${getStatusEmprestimo(e)}</span></td>
              <td>
                <button class="btn btn-sm btn-outline" onclick="App.abrirEmprestimo(${e.devedor_id}, ${e.id})" title="Ver parcelas">
                  <i class="bi bi-eye me-1"></i>Parcelas
                </button>
              </td>
            </tr>
          `).join('') || '<tr><td colspan="5" class="text-center">Nenhum empréstimo</td></tr>'}
        </tbody>
      </table>
    `;
    const botoesDevedor = [];
    botoesDevedor.push({ label: '<i class="bi bi-receipt me-1"></i>Extrato', class: 'btn-outline', onclick: `App.abrirExtratoDevedor(${id})` });
    // Só faz sentido cobrar quem tem algo aberto.
    if (balance.aberto > 0) {
      botoesDevedor.push({ label: '<i class="bi bi-whatsapp me-1"></i>Cobrar tudo', class: 'btn-primary', onclick: `App.abrirCobrancaDevedor(${id})` });
    }
    botoesDevedor.push({ label: 'Fechar', class: 'btn-outline', onclick: 'App.closeModal()' });
    showModal(`Devedor: ${d.nome}`, body, botoesDevedor);
  }

  function editarDevedor(id) {
    const d = getDevedor(id);
    if (!d) return;

    const body = `
      <form id="formDevedor">
        <div class="form-group">
          <label for="devedorNome">Nome *</label>
          <input type="text" id="devedorNome" class="form-control" value="${esc(d.nome)}" required>
        </div>
        <div class="form-group">
          <label for="devedorTelefone">Telefone</label>
          <input type="text" id="devedorTelefone" class="form-control" value="${esc(d.telefone || '')}">
        </div>
        <div class="form-group">
          <label for="devedorWhatsapp">WhatsApp</label>
          <input type="text" id="devedorWhatsapp" class="form-control" value="${esc(d.whatsapp || '')}">
        </div>
        <div class="form-group">
          <label for="devedorEmail">Email</label>
          <input type="email" id="devedorEmail" class="form-control" value="${esc(d.email || '')}">
        </div>
      </form>
    `;
    const buttons = [
      { label: 'Salvar', class: 'btn-primary', onclick: `App.salvarDevedor(${id})` },
      { label: 'Cancelar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ];
    showModal('Editar Devedor', body, buttons);
  }

  function salvarDevedor(id) {
    const nome = document.getElementById('devedorNome').value.trim();
    const telefone = document.getElementById('devedorTelefone').value.trim();
    const whatsapp = document.getElementById('devedorWhatsapp').value.trim();
    const email = document.getElementById('devedorEmail').value.trim();

    if (!nome) {
      toast('Nome é obrigatório.', 'danger');
      return;
    }

    if (id) {
      const d = getDevedor(id);
      if (d) {
        d.nome = nome;
        d.telefone = telefone;
        d.whatsapp = whatsapp;
        d.email = email;
      }
      registrarEvento('devedor_editado', { devedor_id: id, detalhe: nome });
    } else {
      const novoId = nextId('devedores');
      db.devedores.push({
        id: novoId,
        nome,
        telefone,
        whatsapp,
        email
      });
      registrarEvento('devedor_criado', { devedor_id: novoId, detalhe: nome });
    }

    save();
    closeModal();
    toast('Devedor salvo!', 'success');
    navigateTo('devedores');
  }

  // ============================================================
  // Lixeira (desfazer exclusão)
  // ============================================================
  // Excluir por engano é o pior tipo de perda: a que o dono causou sozinho.
  // O item sai da tela na hora, mas fica guardado aqui por LIXEIRA_DIAS dias,
  // com "Desfazer" no aviso e um card na tela Backup.
  function itensLixeira() {
    if (!db || !Array.isArray(db.lixeira)) return [];
    return db.lixeira.slice().sort((a, b) => b.ts - a.ts);
  }

  function guardarNaLixeira(tipo, item) {
    if (!Array.isArray(db.lixeira)) db.lixeira = [];
    const entrada = {
      id: nextId('lixeira'),
      ts: Date.now(),
      tipo,
      // Cópia: o item sai das listas, mas a lixeira precisa dele inteiro.
      item: JSON.parse(JSON.stringify(item))
    };
    db.lixeira.push(entrada);
    // Teto: a lixeira não pode crescer para sempre no localStorage.
    if (db.lixeira.length > LIXEIRA_MAX) db.lixeira = db.lixeira.slice(-LIXEIRA_MAX);
    return entrada;
  }

  function diasRestantesLixeira(entrada) {
    const idade = Math.floor((Date.now() - entrada.ts) / 86400000);
    return Math.max(0, LIXEIRA_DIAS - idade);
  }

  function descricaoLixeira(entrada) {
    if (entrada.tipo === 'devedor') return entrada.item.nome || '—';
    const dono = getDevedor(entrada.item.devedor_id);
    return `${entrada.item.descricao || '—'} — ${fmtBRL(entrada.item.total)} (${dono ? dono.nome : 'devedor excluído'})`;
  }

  function restaurarLixeira(id) {
    const entrada = (db.lixeira || []).find(x => x.id === id);
    if (!entrada) {
      toast('Este item não está mais na lixeira.', 'danger');
      return;
    }

    const copia = entrada.item;

    if (entrada.tipo === 'devedor') {
      // O id pode ter sido usado por outro cadastro depois da exclusão.
      if (db.devedores.some(x => x.id === copia.id)) copia.id = nextId('devedores');
      db._seq.devedores = Math.max(db._seq.devedores || 0, copia.id);
      db.devedores.push(copia);
      registrarEvento('devedor_restaurado', { devedor_id: copia.id, detalhe: copia.nome });
      db.lixeira = db.lixeira.filter(x => x.id !== id);
      save();
      toast('Devedor restaurado.', 'success');
      navigateTo('devedores');
      return;
    }

    if (!getDevedor(copia.devedor_id)) {
      toast('O devedor deste empréstimo também foi excluído. Restaure o devedor primeiro.', 'danger');
      return;
    }
    if (db.emprestimos.some(x => x.id === copia.id)) copia.id = nextId('emprestimos');
    db._seq.emprestimos = Math.max(db._seq.emprestimos || 0, copia.id);
    db.emprestimos.push(copia);
    registrarEvento('emprestimo_restaurado', {
      devedor_id: copia.devedor_id,
      emprestimo_id: copia.id,
      detalhe: `${copia.descricao || '—'} — ${fmtBRL(copia.total)}`
    });
    db.lixeira = db.lixeira.filter(x => x.id !== id);
    save();
    toast('Empréstimo restaurado.', 'success');
    navigateTo('emprestimos');
  }

  function excluirDevedor(id) {
    const d = getDevedor(id);
    if (!d) return;

    if (!confirm(`Excluir o devedor "${d.nome}"?\n\nIsso não apaga os empréstimos associados.`)) return;

    const entrada = guardarNaLixeira('devedor', d);
    db.devedores = db.devedores.filter(x => x.id !== id);
    registrarEvento('devedor_excluido', { devedor_id: id, detalhe: d.nome });
    save();
    toastDesfazer(`Devedor excluído: ${d.nome}`, entrada.id);
    navigateTo('devedores');
  }

  // ============================================================
  // Empréstimos
  // ============================================================

  function renderEmprestimos() {
    const el = document.getElementById('page-emprestimos');
    if (!el) return;

    const filtroDevedor = (el.querySelector('#filtroDevedor')?.value || '').toString();
    const filtroStatus = (el.querySelector('#filtroStatus')?.value || '').toString();

    let lista = db.emprestimos.slice();

    if (filtroDevedor) {
      const devedorId = parseInt(filtroDevedor, 10);
      lista = lista.filter(e => e.devedor_id === devedorId);
    }

    if (filtroStatus) {
      lista = lista.filter(e => getStatusEmprestimo(e) === filtroStatus);
    }

    const rows = lista.map(e => {
      const devedor = getDevedor(e.devedor_id);
      const status = getStatusEmprestimo(e);
      const statusClass = status === 'Quitado' ? 'badge-pago' : (status === 'Atrasado' ? 'badge-atrasado' : 'badge-pendente');
      const parcelasAbertas = getParcelasAbertas(e).length;
      const totalParcelas = (e.parcelas || []).length;

      return `
        <tr>
          <td>${devedor ? esc(devedor.nome) : '—'}</td>
          <td>
            ${esc(e.descricao || '—')}
            ${e.origem === 'assinatura' ? '<span class="badge badge-avencer">Assinatura</span>' : ''}
            ${(e.parcelas || []).some(parcelaBaixada) ? '<span class="badge badge-isento">Baixa</span>' : ''}
            ${(e.parcelas || []).some(p => descontoCentavos(p) > 0) ? '<span class="badge badge-isento">Acordo</span>' : ''}
          </td>
          <td>${fmtDate(e.data)}</td>
          <td>${fmtBRL(e.total)}</td>
          <td>${totalParcelas}</td>
          <td><span class="badge ${statusClass}">${status}</span></td>
          <td>${parcelasAbertas}</td>
          <td>
            <button class="btn btn-sm btn-outline" onclick="App.abrirEmprestimo(${e.devedor_id}, ${e.id})" title="Ver parcelas">
              <i class="bi bi-eye me-1"></i>
            </button>
            <button class="btn btn-sm btn-outline" onclick="App.abrirEditarEmprestimo(${e.id})" title="Editar">
              <i class="bi bi-pencil me-1"></i>
            </button>
            <button class="btn btn-sm btn-outline" onclick="App.excluirEmprestimo(${e.id})" title="Excluir">
              <i class="bi bi-trash me-1"></i>
            </button>
          </td>
        </tr>
      `;
    }).join('');

    const devedoresOptions = db.devedores.map(d => `<option value="${d.id}">${esc(d.nome)}</option>`).join('');

    el.innerHTML = `
      <h2 class="mb-3">Empréstimos</h2>
      ${assinaturasHtml()}
      <div class="table-container">
        <div class="row g-2 mb-3">
          <div class="col-md-4">
            <select id="filtroDevedor" class="form-select" onchange="App.renderEmprestimos()">
              <option value="">Todos os devedores</option>
              ${devedoresOptions}
            </select>
          </div>
          <div class="col-md-4">
            <select id="filtroStatus" class="form-select" onchange="App.renderEmprestimos()">
              <option value="">Todos os status</option>
              <option value="Em aberto" ${filtroStatus === 'Em aberto' ? 'selected' : ''}>Em aberto</option>
              <option value="Atrasado" ${filtroStatus === 'Atrasado' ? 'selected' : ''}>Atrasado</option>
              <option value="Quitado" ${filtroStatus === 'Quitado' ? 'selected' : ''}>Quitado</option>
            </select>
          </div>
        </div>
        <table class="table">
          <thead>
            <tr>
              <th>Devedor</th>
              <th>Descrição</th>
              <th>Data</th>
              <th>Total</th>
              <th>Total Parcelas</th>
              <th>Situação</th>
              <th>Aberto</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody>
            ${rows || '<tr><td colspan="8" class="text-center">Nenhum empréstimo.</td></tr>'}
          </tbody>
        </table>
        <button class="btn btn-primary mt-2" onclick="App.abrirNovoEmprestimo()">
          <i class="bi bi-plus-lg me-1"></i>Novo Empréstimo
        </button>
      </div>
    `;
  }

  function abrirNovoEmprestimo(devedorId) {
    const devedoresOptions = db.devedores.map(d => `<option value="${d.id}"${d.id === devedorId ? ' selected' : ''}>${esc(d.nome)}</option>`).join('');
    const body = `
      <form id="formEmprestimo">
        <div class="form-group">
          <label for="emprestimoDevedor">Devedor *</label>
          <select id="emprestimoDevedor" class="form-select" required>
            <option value="">Selecione</option>
            ${devedoresOptions}
          </select>
        </div>
        <div class="form-group">
          <label for="emprestimoDescricao">Descrição</label>
          <input type="text" id="emprestimoDescricao" class="form-control" placeholder="Ex: Empréstimo para X">
        </div>
        <div class="form-group">
          <label for="emprestimoTotal">Valor total (R$) *</label>
          <input type="number" id="emprestimoTotal" class="form-control" step="0.01" min="0.01" required>
        </div>
        <div class="form-group">
          <label for="emprestimoData">Data do empréstimo *</label>
          <input type="date" id="emprestimoData" class="form-control" required>
        </div>
        <div class="form-group">
          <label for="emprestimoParcelas">Número de parcelas *</label>
          <input type="number" id="emprestimoParcelas" class="form-control" min="1" value="1" required>
        </div>
      </form>
    `;
    const buttons = [
      { label: 'Salvar', class: 'btn-primary', onclick: 'App.salvarEmprestimo(null)' },
      { label: 'Cancelar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ];
    showModal('Novo Empréstimo', body, buttons);
  }

  // Situação de uma parcela na tabela do detalhe.
  function badgeParcela(p) {
    if (parcelaBaixada(p)) return '<span class="badge badge-isento">Baixada</span>';
    if (parcelaQuitada(p)) {
      return descontoCentavos(p) > 0
        ? '<span class="badge badge-pago">Acordo</span>'
        : '<span class="badge badge-pago">Sim</span>';
    }
    if (recebidoCentavos(p) > 0) return '<span class="badge badge-avencer">Parcial</span>';
    return '<span class="badge badge-pendente">Não</span>';
  }

  function abrirEmprestimo(devedorId, emprestimoId) {
    // Chamado com apenas o devedor (botão "+Empréstimo" em Devedores)
    if (emprestimoId === undefined) {
      return abrirNovoEmprestimo(devedorId);
    }

    const e = getEmprestimo(emprestimoId);
    if (!e) return;

    const devedor = getDevedor(e.devedor_id);
    const parcelasBaixadas = (e.parcelas || []).filter(parcelaBaixada);
    const parcelasPagas = (e.parcelas || []).filter(p => parcelaQuitada(p) && !parcelaBaixada(p) && recebidoCentavos(p) > 0);
    const parcelasAbertas = (e.parcelas || []).filter(p => !parcelaQuitada(p));
    const totalPerdoado = (e.parcelas || []).reduce((s, p) => s + perdoadoCentavos(p) / 100, 0);
    const nPerdoadas = (e.parcelas || []).filter(p => perdoadoCentavos(p) > 0).length;

    const body = `
      <p><strong>Devedor:</strong> ${devedor ? esc(devedor.nome) : '—'}</p>
      <p><strong>Descrição:</strong> ${esc(e.descricao || '—')}</p>
      <p><strong>Data:</strong> ${fmtDate(e.data)}</p>
      <p><strong>Total:</strong> ${fmtBRL(e.total)}</p>
      ${nPerdoadas ? `
        <p><strong>Perdoado (não cobrado):</strong> ${fmtBRL(totalPerdoado)} em ${nPerdoadas} parcela(s)
        ${parcelasBaixadas.length ? ` <span class="small text-muted">(${parcelasBaixadas.length} baixada(s))</span>` : ''}</p>
      ` : ''}
      <h5 class="mt-4">Parcelas quitadas: ${parcelasPagas.length} / ${parcelasPagas.length + parcelasAbertas.length}${nPerdoadas ? ` · ${nPerdoadas} fora da cobrança` : ''}</h5>
      <table class="table mt-2">
        <thead>
          <tr>
            <th>Nº</th>
            <th>Valor</th>
            <th>Vencimento</th>
            <th>Pago</th>
            <th>Data pagto</th>
            <th>Ações</th>
          </tr>
        </thead>
        <tbody>
          ${(e.parcelas || []).map(p => `
            <tr>
              <td>${p.numero}ª</td>
              <td>${fmtBRL(p.amount)}${parcelaBaixada(p) ? ' <span class="small text-muted">(baixada)</span>' : ''}${descontoCentavos(p) > 0 ? ` <span class="small text-muted">(perdoado ${fmtBRL(descontoCentavos(p) / 100)})</span>` : ''}${recebidoCentavos(p) > 0 && !parcelaQuitada(p) ? `<br><span class="badge badge-avencer">${fmtBRL(recebidoCentavos(p) / 100)} de ${fmtBRL(p.amount)}</span>` : ''}</td>
              <td>${getVencimentoEmTexto(p)}</td>
              <td>${badgeParcela(p)}</td>
              <td>${p.paid_date ? fmtDate(p.paid_date) : '—'}</td>
              <td>
                ${!parcelaQuitada(p) ? `
                  <button class="btn btn-sm btn-outline" onclick="App.registrarPagamento(${e.id}, ${p.numero})" title="Registrar pagamento">
                    <i class="bi bi-check-lg me-1"></i>Receber
                  </button>
                  <button class="btn btn-sm btn-outline" onclick="App.abrirCobranca(${e.id}, ${p.numero})" title="Lembrete">
                    <i class="bi bi-chat-dots-fill me-1"></i>Lembrete
                  </button>
                  <button class="btn btn-sm btn-outline" onclick="App.baixarParcela(${e.id}, ${p.numero})" title="Deixar de cobrar esta parcela">
                    <i class="bi bi-slash-circle me-1"></i>Baixar
                  </button>
                ` : ''}
                ${(parcelaBaixada(p) || descontoCentavos(p) > 0) ? `
                  <button class="btn btn-sm btn-outline" onclick="App.reabrirParcela(${e.id}, ${p.numero})" title="Voltar a cobrar o que foi baixado/perdoado">
                    <i class="bi bi-arrow-up-circle me-1"></i>Reabrir
                  </button>
                ` : ''}
                ${recebidoCentavos(p) > 0 ? `
                  <button class="btn btn-sm btn-outline" onclick="App.abrirRecibo(${e.id}, ${p.numero})" title="Recibo do pagamento">
                    <i class="bi bi-receipt me-1"></i>Recibo
                  </button>
                  <button class="btn btn-sm btn-outline" onclick="App.desfazerPagamento(${e.id}, ${p.numero})" title="Desfazer pagamento">
                    <i class="bi bi-arrow-counterclockwise me-1"></i>${Array.isArray(p.pagamentos) && p.pagamentos.length > 1 ? 'Desfazer último' : 'Desfazer'}
                  </button>
                ` : ''}
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      ${parcelasAbertas.length ? `
        <div class="d-flex justify-content-end gap-2 mt-3 flex-wrap">
          <button class="btn btn-outline" onclick="App.abrirAcordo(${e.id})" title="Receber um valor menor e perdoar o resto — encerra o empréstimo">
            <i class="bi bi-handshake me-1"></i>Quitar com desconto
          </button>
          <button class="btn btn-outline" onclick="App.baixarParcelasEmAberto(${e.id})" title="Deixar de cobrar todas as parcelas em aberto">
            <i class="bi bi-slash-circle me-1"></i>Baixar as ${parcelasAbertas.length} em aberto
          </button>
          <button class="btn btn-outline" onclick="App.adicionarAoCalendario(${e.id})" title="Baixar um arquivo .ics com as parcelas em aberto deste empréstimo">
            <i class="bi bi-calendar-plus me-1"></i>Adicionar ao calendário
          </button>
        </div>
      ` : ''}
    `;
    showModal(`Empréstimo: ${e.descricao || '—'}`, body, [
      { label: '<i class="bi bi-pencil me-1"></i>Editar', class: 'btn-outline', onclick: `App.abrirEditarEmprestimo(${e.id})` },
      { label: '<i class="bi bi-trash me-1"></i>Excluir', class: 'btn-danger', onclick: `App.excluirEmprestimo(${e.id})` },
      { label: 'Fechar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ]);
  }

  // ============================================================
  // Baixa de parcela (deixar de cobrar)
  // ============================================================
  // Caso real: empréstimo de 12 parcelas, mas só 2 serão cobradas. A parcela
  // baixada continua no empréstimo (com o histórico), porém sai das Cobranças,
  // do dashboard e do calendário — e não entra como recebimento.
  function marcarBaixada(p) {
    p.baixada = true;
    p.baixada_em = Date.now();
    sincronizarParcela(p);
  }

  function voltarAoEmprestimo(emprestimoId) {
    const e = getEmprestimo(emprestimoId);
    if (e) abrirEmprestimo(e.devedor_id, e.id);
  }

  function baixarParcela(emprestimoId, parcelaNumero, confirmado) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;
    const p = (e.parcelas || []).find(x => x.numero === parcelaNumero);
    if (!p || parcelaQuitada(p) || parcelaBaixada(p)) return;

    if (!confirmado) {
      const recebido = recebidoCentavos(p) / 100;
      showModal('Baixar parcela', `
        <p><strong>${p.numero}ª parcela</strong> de ${esc(e.descricao || '—')} — ${fmtBRL(p.amount)}, vence ${getVencimentoEmTexto(p)}.</p>
        <p>Baixar significa <strong>deixar de cobrar</strong> este valor. A parcela sai das Cobranças, do
        dashboard e do calendário, e não entra como recebido.</p>
        ${recebido > 0 ? `<p class="small text-warning">Já recebido nela: ${fmtBRL(recebido)}. Isso continua contando como recebido; a baixa perdoa o que falta.</p>` : ''}
        <p class="text-muted small mb-0">Dá para reabrir depois, no detalhe do empréstimo — nada é apagado.</p>
      `, [
        { label: 'Baixar', class: 'btn-danger', onclick: `App.baixarParcela(${e.id}, ${p.numero}, true)` },
        { label: 'Voltar', class: 'btn-outline', onclick: `App.voltarAoEmprestimo(${e.id})` }
      ]);
      return;
    }

    marcarBaixada(p);
    registrarEvento('parcela_baixada', {
      devedor_id: e.devedor_id,
      emprestimo_id: e.id,
      detalhe: `${p.numero}ª parcela de ${e.descricao || '—'} — ${fmtBRL(p.amount)} deixou de ser cobrada`
    });
    save();
    toast(`Parcela ${p.numero}ª baixada: não será cobrada.`);
    abrirEmprestimo(e.devedor_id, e.id);
  }

  function baixarParcelasEmAberto(emprestimoId) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;
    const abertas = getParcelasAbertas(e);
    if (!abertas.length) {
      toast('Não há parcela em aberto neste empréstimo.', 'warning');
      return;
    }
    const total = abertas.reduce((s, p) => s + faltaCentavos(p) / 100, 0);
    showModal('Baixar parcelas em aberto', `
      <p><strong>${abertas.length} parcela(s)</strong> de ${esc(e.descricao || '—')} deixam de ser cobradas: ${fmtBRL(total)} no total.</p>
      <ul class="small mb-3">
        ${abertas.map(p => `<li>${p.numero}ª — ${fmtBRL(p.amount)} — vence ${getVencimentoEmTexto(p)}</li>`).join('')}
      </ul>
      <p class="text-muted small mb-0">As parcelas já pagas não mudam. Cada baixa pode ser desfeita depois, uma a uma.</p>
    `, [
      { label: `Baixar ${abertas.length} parcela(s)`, class: 'btn-danger', onclick: `App.confirmarBaixaRestantes(${e.id})` },
      { label: 'Voltar', class: 'btn-outline', onclick: `App.voltarAoEmprestimo(${e.id})` }
    ]);
  }

  function confirmarBaixaRestantes(emprestimoId) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;
    const abertas = getParcelasAbertas(e);
    if (!abertas.length) {
      abrirEmprestimo(e.devedor_id, e.id);
      return;
    }
    const total = abertas.reduce((s, p) => s + faltaCentavos(p) / 100, 0);
    const numeros = abertas.map(p => p.numero);

    abertas.forEach(marcarBaixada);
    registrarEvento('parcela_baixada', {
      devedor_id: e.devedor_id,
      emprestimo_id: e.id,
      detalhe: `${numeros[0]}ª a ${numeros[numeros.length - 1]}ª parcela de ${e.descricao || '—'} — ${abertas.length} parcela(s), ${fmtBRL(total)} deixaram de ser cobradas`
    });
    save();
    toast(`${abertas.length} parcela(s) baixada(s): não serão cobradas.`);
    abrirEmprestimo(e.devedor_id, e.id);
  }

  // Reabrir serve para a baixa e também para o desconto de acordo: o que foi
  // perdoado volta a ser cobrado (os pagamentos já recebidos ficam).
  function reabrirParcela(emprestimoId, parcelaNumero) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;
    const p = (e.parcelas || []).find(x => x.numero === parcelaNumero);
    if (!p || (!parcelaBaixada(p) && !descontoCentavos(p))) return;

    delete p.baixada;
    delete p.baixada_em;
    delete p.desconto;
    sincronizarParcela(p);
    registrarEvento('parcela_reaberta', {
      devedor_id: e.devedor_id,
      emprestimo_id: e.id,
      detalhe: `${p.numero}ª parcela de ${e.descricao || '—'} voltou a ser cobrada`
    });
    save();
    toast(`Parcela ${p.numero}ª voltou a ser cobrada.`, 'warning');
    abrirEmprestimo(e.devedor_id, e.id);
  }

  // ============================================================
  // Quitar com desconto (acordo)
  // ============================================================
  // Caso real: a dívida é de R$ 500, a pessoa paga R$ 400 e combina que está
  // encerrado. Antes só dava para registrar os 400 (o resto ficava em aberto
  // para sempre) ou editar o banco na mão. Aqui o valor recebido é distribuído
  // nas parcelas em aberto (mais antigas primeiro) e o que sobrar em cada uma
  // vira `desconto` — sai do saldo e das Cobranças sem apagar o histórico.
  function totalEmAberto(emprestimo) {
    return getParcelasAbertas(emprestimo).reduce((s, p) => s + faltaCentavos(p), 0);
  }

  function valorDigitado(id) {
    const campo = document.getElementById(id);
    if (!campo) return NaN;
    const v = parseFloat(String(campo.value).replace(',', '.'));
    return isFinite(v) ? v : NaN;
  }

  function atualizarPreviaAcordo() {
    const el = document.getElementById('acordoPrevia');
    if (!el) return;
    const aberto = Number(el.getAttribute('data-aberto')) || 0;
    const valor = valorDigitado('acordoValor');
    if (!isFinite(valor) || valor <= 0) {
      el.textContent = 'Informe quanto vai receber para encerrar.';
      return;
    }
    const centavos = Math.round(valor * 100);
    if (centavos >= aberto) {
      el.textContent = 'Esse valor quita tudo: registre o pagamento normal, sem desconto.';
      return;
    }
    el.textContent = `Recebendo ${fmtBRL(centavos / 100).replace(/\u00a0/g, ' ')} agora, `
      + `${fmtBRL((aberto - centavos) / 100).replace(/\u00a0/g, ' ')} serão perdoados e o empréstimo fica quitado.`;
  }

  function abrirAcordo(emprestimoId) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;
    const aberto = totalEmAberto(e);
    if (!aberto) {
      toast('Não há parcela em aberto neste empréstimo.', 'warning');
      return;
    }
    const devedor = getDevedor(e.devedor_id);
    const body = `
      <p><strong>Devedor:</strong> ${devedor ? esc(devedor.nome) : '—'}</p>
      <p><strong>Em aberto:</strong> ${fmtBRL(aberto / 100)}</p>
      <div class="form-group">
        <label for="acordoValor">Quanto vai receber para encerrar (R$) *</label>
        <input type="number" id="acordoValor" class="form-control" step="0.01" min="0.01" max="${((aberto - 1) / 100).toFixed(2)}" value="${(aberto / 100).toFixed(2)}" oninput="App.atualizarPreviaAcordo()" required>
      </div>
      <div class="form-group">
        <label for="acordoData">Quando o dinheiro chegou *</label>
        <input type="date" id="acordoData" class="form-control" max="${todayStr()}" value="${todayStr()}" required>
      </div>
      <div id="acordoPrevia" class="alert alert-info small mb-0" data-aberto="${aberto}"></div>
      <p class="text-muted small mt-2 mb-0">
        O que faltar vira desconto: as parcelas ficam quitadas, saem das Cobranças e do saldo, mas o
        valor perdoado continua visível no empréstimo e no Histórico. Dá para reabrir uma parcela no
        detalhe do empréstimo se o acordo não fechar.
      </p>
    `;
    abrirDepoisDoModalAtual(() => {
      showModal('Quitar com desconto', body, [
        { label: 'Fechar acordo', class: 'btn-success', onclick: `App.confirmarAcordo(${e.id})` },
        { label: 'Cancelar', class: 'btn-outline', onclick: 'App.closeModal()' }
      ]);
      atualizarPreviaAcordo();
    });
  }

  function confirmarAcordo(emprestimoId) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;
    const aberto = totalEmAberto(e);
    if (!aberto) {
      closeModal();
      toast('Não há parcela em aberto neste empréstimo.', 'warning');
      return;
    }
    const valor = valorDigitado('acordoValor');
    if (!isFinite(valor) || valor <= 0) {
      toast('Informe um valor maior que zero.', 'danger');
      return;
    }
    const centavos = Math.round(valor * 100);
    if (centavos >= aberto) {
      toast('Para quitar pelo valor cheio, registre o pagamento normal (sem desconto).', 'warning');
      return;
    }
    const campoData = document.getElementById('acordoData');
    const dataIso = campoData ? String(campoData.value || '') : todayStr();
    if (!dataIsoValida(dataIso)) {
      toast('Informe a data em que o dinheiro chegou.', 'danger');
      return;
    }
    if (dataIso > todayStr()) {
      toast('A data do recebimento não pode ser no futuro.', 'danger');
      return;
    }

    const ts = tsDeDataIso(dataIso);
    let restante = centavos;
    const abertas = getParcelasAbertas(e);
    abertas.forEach(p => {
      const falta = faltaCentavos(p);
      const aplicado = Math.min(falta, restante);
      if (aplicado > 0) {
        if (!Array.isArray(p.pagamentos)) p.pagamentos = [];
        p.pagamentos.push({ ts, centavos: aplicado });
        restante -= aplicado;
      }
      const sobra = falta - aplicado;
      if (sobra > 0) p.desconto = { ts, centavos: sobra };
      sincronizarParcela(p);
    });

    const perdoado = aberto - centavos;
    const devedor = getDevedor(e.devedor_id);
    registrarEvento('acordo', {
      devedor_id: e.devedor_id,
      emprestimo_id: e.id,
      detalhe: `${devedor ? devedor.nome : '—'} — ${e.descricao || '—'} — recebido ${fmtBRL(centavos / 100)}, perdoado ${fmtBRL(perdoado / 100)} (${abertas.length} parcela(s))`
        + (dataIso === todayStr() ? '' : ` — recebido em ${fmtDate(dataIso)}`)
    });

    // Assinatura: com tudo quitado, a próxima cobrança entra na hora.
    const geradas = e.origem === 'assinatura' ? gerarCobrancasAssinatura() : 0;

    save();
    closeModal();
    renderizarPaginaAtual();
    toast(`Acordo fechado: ${fmtBRL(centavos / 100)} recebidos, ${fmtBRL(perdoado / 100)} perdoados.`
      + (geradas ? ' A próxima cobrança da assinatura já foi lançada.' : ''), 'success');
  }

  function abrirEditarEmprestimo(id) {
    const e = getEmprestimo(id);
    if (!e) return;

    const parcelas = e.parcelas || [];
    // Com parcela já paga ou baixada, valor/data/quantidade ficam travados:
    // recalcular apagaria o histórico de pagamento e as baixas.
    const temPagas = parcelas.some(p => recebidoCentavos(p) > 0 || parcelaBaixada(p));
    const travado = temPagas ? 'disabled' : '';
    const devedoresOptions = db.devedores
      .map(d => `<option value="${d.id}"${d.id === e.devedor_id ? ' selected' : ''}>${esc(d.nome)}</option>`)
      .join('');

    const body = `
      <form id="formEmprestimo">
        <input type="hidden" id="emprestimoTemPagas" value="${temPagas ? '1' : '0'}">
        <div class="form-group">
          <label for="emprestimoDevedor">Devedor *</label>
          <select id="emprestimoDevedor" class="form-select" required>
            ${devedoresOptions}
          </select>
        </div>
        <div class="form-group">
          <label for="emprestimoDescricao">Descrição</label>
          <input type="text" id="emprestimoDescricao" class="form-control" value="${esc(e.descricao || '')}">
        </div>
        <div class="form-group">
          <label for="emprestimoTotal">Valor total (R$) *</label>
          <input type="number" id="emprestimoTotal" class="form-control" step="0.01" min="0.01" value="${e.total}" required ${travado}>
        </div>
        <div class="form-group">
          <label for="emprestimoData">Data do empréstimo *</label>
          <input type="date" id="emprestimoData" class="form-control" value="${e.data}" required ${travado}>
        </div>
        <div class="form-group">
          <label for="emprestimoParcelas">Número de parcelas *</label>
          <input type="number" id="emprestimoParcelas" class="form-control" min="1" value="${parcelas.length || 1}" required ${travado}>
        </div>
        ${temPagas ? '<p class="text-muted small mb-0">Este empréstimo já tem parcela paga ou baixada, então valor, data e número de parcelas estão travados para não alterar o histórico. Para mudá-los, desfaça os pagamentos (e reabra as baixas) no detalhe do empréstimo.</p>' : ''}
      </form>
    `;
    const buttons = [
      { label: '<i class="bi bi-trash me-1"></i>Excluir', class: 'btn-danger', onclick: `App.excluirEmprestimo(${e.id})` },
      { label: 'Salvar', class: 'btn-primary', onclick: `App.salvarEmprestimo(${e.id})` },
      { label: 'Cancelar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ];
    showModal('Editar Empréstimo', body, buttons);
  }

  function salvarEmprestimo(id) {
    const devedorId = parseInt(document.getElementById('emprestimoDevedor').value, 10);
    const descricao = document.getElementById('emprestimoDescricao').value.trim();
    const flagPagas = document.getElementById('emprestimoTemPagas');
    const somenteCabecalho = !!(id && flagPagas && flagPagas.value === '1');

    if (!devedorId) {
      toast('Selecione o devedor.', 'danger');
      return;
    }

    if (id) {
      const e = getEmprestimo(id);
      if (!e) return;

      e.devedor_id = devedorId;
      e.descricao = descricao;

      if (!somenteCabecalho) {
        const total = parseFloat(document.getElementById('emprestimoTotal').value);
        const data = document.getElementById('emprestimoData').value;
        const parcelasCount = parseInt(document.getElementById('emprestimoParcelas').value, 10);

        if (!total || total <= 0 || !data || !parcelasCount || parcelasCount < 1) {
          toast('Preencha todos os campos obrigatórios.', 'danger');
          return;
        }

        e.total = total;
        e.data = data;
        e.parcelas = montarParcelas(total, data, parcelasCount);
      }

      registrarEvento('emprestimo_editado', { devedor_id: devedorId, emprestimo_id: e.id, detalhe: `${descricao || '—'} — ${fmtBRL(e.total)}` });
      save();
      closeModal();
      toast('Empréstimo atualizado!', 'success');
      navigateTo('emprestimos');
      return;
    }

    const total = parseFloat(document.getElementById('emprestimoTotal').value);
    const data = document.getElementById('emprestimoData').value;
    const parcelasCount = parseInt(document.getElementById('emprestimoParcelas').value, 10);

    if (!total || total <= 0 || !data || !parcelasCount || parcelasCount < 1) {
      toast('Preencha todos os campos obrigatórios.', 'danger');
      return;
    }

    const novoEmprestimo = nextId('emprestimos');
    db.emprestimos.push({
      id: novoEmprestimo,
      devedor_id: devedorId,
      descricao,
      total,
      data,
      parcelas: montarParcelas(total, data, parcelasCount)
    });
    registrarEvento('emprestimo_criado', { devedor_id: devedorId, emprestimo_id: novoEmprestimo, detalhe: `${descricao || '—'} — ${fmtBRL(total)} em ${parcelasCount}x` });

    save();
    closeModal();
    toast('Empréstimo salvo!', 'success');
    navigateTo('emprestimos');
  }

  function montarParcelas(total, data, quantidade) {
    const valores = distribuirParcelas(total, quantidade);
    const parcelas = [];
    for (let i = 1; i <= quantidade; i++) {
      parcelas.push({
        numero: i,
        amount: valores[i - 1],
        due_date: addMonthsToDate(data, i - 1),
        pago: false,
        paid_date: null,
        pagamentos: []
      });
    }
    return parcelas;
  }

  // Divide em centavos para a soma bater exatamente com o total:
  // 100 em 3x -> 33,34 + 33,33 + 33,33 (antes dava 99,99).
  function distribuirParcelas(total, quantidade) {
    const totalCentavos = Math.round(total * 100);
    const base = Math.floor(totalCentavos / quantidade);
    const resto = totalCentavos - base * quantidade;
    const valores = [];
    for (let i = 1; i <= quantidade; i++) {
      valores.push((base + (i <= resto ? 1 : 0)) / 100);
    }
    return valores;
  }

  function excluirEmprestimo(id) {
    const e = getEmprestimo(id);
    if (!e) return;

    // Cobrança de assinatura: o período é derivado das cobranças que existem, então
    // apagar faria a assinatura lançar o mês de novo. Quem decide é o usuário.
    if (e.origem === 'assinatura' && e.assinatura_id) {
      const a = getAssinatura(e.assinatura_id);
      const periodo = Number(e.periodo) || 0;
      const venc = a ? vencimentoAssinatura(a, periodo) : e.data;
      showModal('Excluir cobrança de assinatura', `
        <p>Esta cobrança foi gerada pela assinatura <strong>${esc(e.descricao || '—')}</strong>
        (período ${periodoEmTexto(venc)}).</p>
        <p class="mb-2">A assinatura lança sozinha todo período que não tem cobrança. O que fazer com ${periodoEmTexto(venc)}?</p>
        <ul class="small text-muted mb-0">
          <li><strong>Lançar de novo</strong> — apaga este lançamento e a assinatura cria o período outra vez, com o valor e a frequência atuais.</li>
          <li><strong>Excluir de vez</strong> — o período não volta, mesmo com a assinatura ativa.</li>
        </ul>
      `, [
        { label: 'Lançar de novo', class: 'btn-primary', onclick: `App.excluirCobrancaAssinatura(${id}, false)` },
        { label: 'Excluir de vez', class: 'btn-danger', onclick: `App.excluirCobrancaAssinatura(${id}, true)` },
        { label: 'Cancelar', class: 'btn-outline', onclick: 'App.closeModal()' }
      ]);
      return;
    }

    const totalParcelas = (e.parcelas || []).length;
    const pagas = (e.parcelas || []).filter(p => recebidoCentavos(p) > 0).length;
    if (!confirm(`Excluir o empréstimo "${e.descricao || '—'}" (${totalParcelas} parcela(s), ${pagas} com pagamento)?\n\nAs parcelas em aberto somem junto.`)) return;

    const entrada = guardarNaLixeira('emprestimo', e);
    db.emprestimos = db.emprestimos.filter(x => x.id !== id);
    registrarEvento('emprestimo_excluido', { devedor_id: e.devedor_id, emprestimo_id: id, detalhe: `${e.descricao || '—'} — ${fmtBRL(e.total)}` });
    save();
    closeModal();
    toastDesfazer(`Empréstimo excluído: ${e.descricao || '—'}`, entrada.id);
    navigateTo('emprestimos');
  }

  // Chamado pelo modal de exclusão de uma cobrança de assinatura.
  // ignorarPeriodo = true: grava o período em periodos_ignorados e ele não é
  // mais lançado; false: apaga e deixa a assinatura recriar o período.
  function excluirCobrancaAssinatura(id, ignorarPeriodo) {
    const e = getEmprestimo(id);
    if (!e) return;

    const assinatura = getAssinatura(e.assinatura_id);
    if (ignorarPeriodo && assinatura) {
      const ignorados = Array.isArray(assinatura.periodos_ignorados)
        ? assinatura.periodos_ignorados
        : (assinatura.periodos_ignorados = []);
      const periodo = Number(e.periodo) || 0;
      if (!ignorados.includes(periodo)) ignorados.push(periodo);
      ignorados.sort((x, y) => x - y);
    }

    db.emprestimos = db.emprestimos.filter(x => x.id !== id);
    registrarEvento('emprestimo_excluido', { devedor_id: e.devedor_id, emprestimo_id: id, detalhe: `${e.descricao || '—'} (cobrança de assinatura)` });
    save();
    closeModal();

    // Sem ninguém em aberto a assinatura lança a próxima na hora; com outra
    // cobrança em aberto, o período volta quando ela for paga (ou por "Gerar agora").
    const criadas = ignorarPeriodo ? 0 : gerarCobrancasAssinatura();
    toast(ignorarPeriodo
      ? 'Cobrança excluída — este período não será lançado de novo.'
      : (criadas ? 'Cobrança excluída e lançada de novo com os valores atuais da assinatura.' : 'Cobrança excluída.'),
      'success');
    navigateTo('emprestimos');
  }

  // ============================================================
  // Assinaturas (cobrança recorrente — Spotify, YouTube, etc.)
  // ============================================================
  // A regra em db.assinaturas só descreve a recorrência. Cada cobrança gerada
  // é um empréstimo normal de 1 parcela, marcado com origem:'assinatura', para
  // dashboard, Cobranças, pagamento, desfazer, saldo do devedor e backup
  // funcionarem sem código novo (e sem um segundo fluxo de pagamento).

  // Frequência = um número + uma unidade ("a cada 3 meses" cobre trimestral,
  // semestral, a cada 10 dias…). Antes era uma lista fechada de 5 opções, o que
  // deixava trimestral (e qualquer outro intervalo) de fora.
  const UNIDADES_FREQ = {
    dia: { singular: 'dia', plural: 'dias', seletor: 'dia(s)' },
    mes: { singular: 'mês', plural: 'meses', seletor: 'mês(es)' },
    ano: { singular: 'ano', plural: 'anos', seletor: 'ano(s)' }
  };

  // Banco antigo (v15..v21) guardava a string; a conversão acontece na leitura,
  // então backup velho abre sem migração.
  const FREQ_ANTIGAS = {
    semanal: { n: 7, unidade: 'dia' },
    quinzenal: { n: 14, unidade: 'dia' },
    mensal: { n: 1, unidade: 'mes' },
    bimestral: { n: 2, unidade: 'mes' },
    anual: { n: 1, unidade: 'ano' }
  };

  // Teto do campo: evita "a cada 0" (laço infinito) e "a cada 9999" (milhares
  // de cobranças lançadas de uma vez numa data antiga por engano).
  const FREQ_MAX = 120;

  const FREQ_NOMES = {
    'dia:1': 'Diário', 'dia:7': 'Semanal', 'dia:14': 'Quinzenal', 'dia:15': 'Quinzenal',
    'mes:1': 'Mensal', 'mes:2': 'Bimestral', 'mes:3': 'Trimestral', 'mes:4': 'Quadrimestral',
    'mes:6': 'Semestral', 'mes:12': 'Anual', 'ano:1': 'Anual'
  };

  function normalizarFrequencia(f) {
    if (typeof f === 'string') return FREQ_ANTIGAS[f] || { n: 1, unidade: 'mes' };
    const n = Math.floor(Number(f && f.n));
    const unidade = f && UNIDADES_FREQ[f.unidade] ? f.unidade : 'mes';
    if (!isFinite(n) || n < 1) return { n: 1, unidade: 'mes' };
    return { n, unidade };
  }

  // "3 meses", "1 mês", "1 ano" (12 meses é o mesmo que 1 ano).
  function freqIntervalo(f) {
    const { n, unidade } = normalizarFrequencia(f);
    if (unidade === 'mes' && n === 12) return '1 ano';
    const u = UNIDADES_FREQ[unidade];
    return `${n} ${n === 1 ? u.singular : u.plural}`;
  }

  function freqNome(f) {
    const { n, unidade } = normalizarFrequencia(f);
    if (unidade === 'mes' && n === 12) return 'Anual';
    return FREQ_NOMES[`${unidade}:${n}`] || '';
  }

  // "Trimestral (3 meses)" quando o intervalo tem nome; "A cada 10 dias" quando não.
  function freqLabel(f) {
    const { n, unidade } = normalizarFrequencia(f);
    const nome = freqNome({ n, unidade });
    const detalhe = freqIntervalo({ n, unidade });
    return nome ? `${nome} (${detalhe})` : `A cada ${detalhe}`;
  }

  function listaAssinaturas() {
    return db.assinaturas || (db.assinaturas = []);
  }

  function getAssinatura(id) {
    return listaAssinaturas().find(a => a.id === id);
  }

  // Data local + N dias, em ISO. Não usar toISOString(): é UTC e adianta um
  // dia à noite no Brasil.
  function somaDias(dataIso, dias) {
    const [y, m, d] = dataIso.split('-').map(Number);
    const dt = new Date(y, m - 1, d + dias);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  }

  // Vencimento do período n (0 = primeiro), sempre calculado a partir do
  // primeiro vencimento. Somar mês a mês faria 31/01 -> 28/02 -> 28/03 e o
  // dia 31 nunca voltaria.
  function vencimentoAssinatura(a, n) {
    if (!a || !a.primeiro_vencimento) return '';
    const { n: passo, unidade } = normalizarFrequencia(a.frequencia);
    const periodo = Number(n) || 0;
    if (unidade === 'dia') return somaDias(a.primeiro_vencimento, passo * periodo);
    const meses = unidade === 'ano' ? 12 * passo : passo;
    return addMonthsToDate(a.primeiro_vencimento, meses * periodo);
  }

  function periodoEmTexto(venc) {
    if (!venc) return '—';
    const [y, m] = venc.split('-');
    const meses = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
    return `${meses[parseInt(m, 10) - 1]}/${y}`;
  }

  function cobrancaGerada(assinaturaId, periodo) {
    return db.emprestimos.find(e => e.origem === 'assinatura' && e.assinatura_id === assinaturaId && Number(e.periodo) === Number(periodo));
  }

  function cobrancasAbertasAssinatura(assinaturaId) {
    // Parcela com pagamento parcial ainda está em aberto: a próxima cobrança só
    // entra quando a atual for quitada.
    return db.emprestimos.filter(e => e.origem === 'assinatura' && e.assinatura_id === assinaturaId &&
      (e.parcelas || []).some(p => !parcelaQuitada(p)));
  }

  // Primeiro período que ainda não tem cobrança (pulando os excluídos de vez).
  // É daqui que sai a geração: um período apagado volta a aparecer, em vez de
  // ficar faltando para sempre como acontecia com o ponteiro periodo_atual.
  function proximoPeriodoAssinatura(a, inicio = 0) {
    const ignorados = Array.isArray(a && a.periodos_ignorados) ? a.periodos_ignorados : [];
    let p = Math.max(0, Number(inicio) || 0);
    while (p < 5000 && (cobrancaGerada(a.id, p) || ignorados.includes(p))) p++;
    return p;
  }

  // O que a assinatura deveria ter lançado agora: todos os períodos já vencidos
  // (data <= hoje) e, se não sobrou nenhuma cobrança em aberto, a próxima —
  // mesmo que ainda esteja no futuro. Assim ela nasce com a primeira parcela
  // já lançada e, paga a atual, a seguinte entra sozinha.
  function periodosParaGerar(a) {
    const out = [];
    if (!a || !a.ativa || !a.primeiro_vencimento) return out;

    const hoje = todayStr();
    let p = proximoPeriodoAssinatura(a);
    let voltas = 0;
    while (voltas++ < 120) {
      const venc = vencimentoAssinatura(a, p);
      if (!venc || venc > hoje) break;
      out.push({ periodo: p, venc });
      p = proximoPeriodoAssinatura(a, p + 1);
    }

    if (!out.length && !cobrancasAbertasAssinatura(a.id).length) {
      const venc = vencimentoAssinatura(a, p);
      if (venc) out.push({ periodo: p, venc });
    }
    return out;
  }

  // A cobrança que o cliente deve agora é a mais antiga em aberto; sem nenhuma
  // em aberto, a próxima que a assinatura vai lançar.
  function proximaCobrancaAssinatura(a) {
    const abertas = cobrancasAbertasAssinatura(a.id)
      .map(e => (e.parcelas || []).find(p => !parcelaQuitada(p)))
      .filter(Boolean)
      .map(p => p.due_date)
      .sort();
    if (abertas.length) return { venc: abertas[0], abertas: abertas.length };
    return { venc: vencimentoAssinatura(a, proximoPeriodoAssinatura(a)), abertas: 0 };
  }

  function criarCobrancaAssinatura(a, periodo) {
    const venc = vencimentoAssinatura(a, periodo);
    db.emprestimos.push({
      id: nextId('emprestimos'),
      devedor_id: a.devedor_id,
      descricao: a.nome,
      total: a.valor,
      data: venc,
      parcelas: [{ numero: 1, amount: a.valor, due_date: venc, pago: false, paid_date: null, pagamentos: [] }],
      origem: 'assinatura',
      assinatura_id: a.id,
      periodo
    });
    return venc;
  }

  // Lança o que falta (ver periodosParaGerar). Idempotente: só cria período sem
  // cobrança, então rodar na abertura e depois de cada pagamento não duplica.
  function gerarCobrancasAssinatura() {
    let criadas = 0;
    listaAssinaturas().forEach(a => {
      const pendentes = periodosParaGerar(a);
      if (!pendentes.length) return;
      pendentes.forEach(item => {
        criarCobrancaAssinatura(a, item.periodo);
        criadas++;
        const nova = cobrancaGerada(a.id, item.periodo);
        registrarEvento('cobranca_gerada', {
          devedor_id: a.devedor_id,
          emprestimo_id: nova ? nova.id : null,
          detalhe: `${a.nome} — ${periodoEmTexto(item.venc)} — ${fmtBRL(a.valor)}`
        });
      });
      // Campo antigo: mantido só para dados/backups antigos continuarem legíveis.
      a.periodo_atual = proximoPeriodoAssinatura(a);
    });
    if (criadas) save();
    return criadas;
  }

  // Quanto as assinaturas ativas renderiam por mês (qualquer intervalo
  // convertido), só para o número do dashboard.
  function valorMensalAssinaturas() {
    return listaAssinaturas().filter(a => a.ativa).reduce((soma, a) => {
      const v = Number(a.valor) || 0;
      const { n, unidade } = normalizarFrequencia(a.frequencia);
      if (unidade === 'dia') return soma + v * (365.25 / 12) / n;
      if (unidade === 'ano') return soma + v / (12 * n);
      return soma + v / n;
    }, 0);
  }

  function assinaturasHtml() {
    const lista = listaAssinaturas();
    if (!lista.length) {
      return `
        <div class="table-container mb-4">
          <h4 class="mb-2"><i class="bi bi-arrow-repeat me-2"></i>Assinaturas</h4>
          <p class="text-muted mb-2">
            Para quando você divide uma conta recorrente (Spotify, YouTube…) e a pessoa te paga todo mês:
            você define o valor e a frequência, e o app cria a cobrança sozinho a cada vencimento.
          </p>
          <button class="btn btn-primary" onclick="App.abrirAssinatura()">
            <i class="bi bi-plus-lg me-1"></i>Nova assinatura
          </button>
        </div>
      `;
    }

    const rows = lista.map(a => {
      const devedor = getDevedor(a.devedor_id);
      const proxima = proximaCobrancaAssinatura(a);
      return `
        <tr>
          <td>${devedor ? esc(devedor.nome) : '—'}</td>
          <td>
            ${esc(a.nome || '—')}
            ${a.ativa ? '' : '<span class="badge badge-pendente">Pausada</span>'}
          </td>
          <td>${fmtBRL(a.valor)}</td>
          <td>${freqLabel(a.frequencia)}</td>
          <td>${a.ativa ? `${fmtDate(proxima.venc)} <span class="text-muted small">(${periodoEmTexto(proxima.venc)}${proxima.abertas > 1 ? ` · ${proxima.abertas} em aberto` : ''})</span>` : '—'}</td>
          <td>
            <button class="btn btn-sm btn-outline" onclick="App.gerarCobrancaAssinaturaAgora(${a.id})" title="Gerar a próxima cobrança agora">
              <i class="bi bi-lightning-charge me-1"></i>Gerar agora
            </button>
            <button class="btn btn-sm btn-outline" onclick="App.abrirAssinatura(${a.id})" title="Editar">
              <i class="bi bi-pencil me-1"></i>
            </button>
            <button class="btn btn-sm btn-outline" onclick="App.excluirAssinatura(${a.id})" title="Excluir">
              <i class="bi bi-trash me-1"></i>
            </button>
          </td>
        </tr>
      `;
    }).join('');

    return `
      <div class="table-container mb-4">
        <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
          <h4 class="mb-0"><i class="bi bi-arrow-repeat me-2"></i>Assinaturas</h4>
          <span class="text-muted small">${fmtBRL(valorMensalAssinaturas())} por mês (ativas)</span>
        </div>
        <table class="table">
          <thead>
            <tr>
              <th>Devedor</th>
              <th>Assinatura</th>
              <th>Valor</th>
              <th>Frequência</th>
              <th>Próxima cobrança</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
        <button class="btn btn-primary mt-2" onclick="App.abrirAssinatura()">
          <i class="bi bi-plus-lg me-1"></i>Nova assinatura
        </button>
      </div>
    `;
  }

  function abrirAssinatura(id) {
    const a = id ? getAssinatura(id) : null;
    if (id && !a) return;

    const devedoresOptions = db.devedores
      .map(d => `<option value="${d.id}"${a && d.id === a.devedor_id ? ' selected' : ''}>${esc(d.nome)}</option>`)
      .join('');
    const freqInicial = normalizarFrequencia(a ? a.frequencia : 'mensal');
    const unidadesOptions = Object.keys(UNIDADES_FREQ)
      .map(u => `<option value="${u}"${freqInicial.unidade === u ? ' selected' : ''}>${UNIDADES_FREQ[u].seletor}</option>`)
      .join('');

    const body = `
      <form id="formAssinatura">
        <div class="form-group">
          <label for="assDevedor">Devedor *</label>
          <select id="assDevedor" class="form-select" required>
            <option value="">Selecione</option>
            ${devedoresOptions}
          </select>
        </div>
        <div class="form-group">
          <label for="assNome">Assinatura *</label>
          <input type="text" id="assNome" class="form-control" placeholder="Ex: Spotify Família" value="${a ? esc(a.nome) : ''}" required>
        </div>
        <div class="form-group">
          <label for="assValor">Valor por cobrança (R$) *</label>
          <input type="number" id="assValor" class="form-control" step="0.01" min="0.01" value="${a ? a.valor : ''}" required>
        </div>
        <div class="form-group">
          <label for="assFreqN">Criar uma cobrança nova a cada *</label>
          <div class="d-flex gap-2">
            <input type="number" id="assFreqN" class="form-control" style="max-width:110px;" min="1" max="${FREQ_MAX}" step="1"
              value="${freqInicial.n}" required oninput="App.atualizarPreviaFrequencia()">
            <select id="assFreqUnidade" class="form-select" onchange="App.atualizarPreviaFrequencia()">${unidadesOptions}</select>
          </div>
          <div class="form-text" id="assFreqPrevia"></div>
        </div>
        <div class="form-group">
          <label for="assVencimento">Primeiro vencimento *</label>
          <input type="date" id="assVencimento" class="form-control" value="${a ? a.primeiro_vencimento : todayStr()}" required onchange="App.atualizarPreviaFrequencia()">
        </div>
        <div class="form-check mb-2">
          <input type="checkbox" id="assAtiva" class="form-check-input" ${!a || a.ativa ? 'checked' : ''}>
          <label class="form-check-label" for="assAtiva">Ativa (gerar cobranças)</label>
        </div>
        <p class="text-muted small mb-0">
          A assinatura já nasce com a primeira cobrança lançada, mesmo que o vencimento esteja no futuro. Quando você registra
          o pagamento, a próxima é criada na hora; e se o app ficar dias sem abrir, as que venceram nesse meio-tempo aparecem
          juntas. Cada cobrança vira um empréstimo de 1 parcela, com pagamento e lembrete iguais aos outros.
        </p>
      </form>
    `;
    showModal(a ? 'Editar assinatura' : 'Nova assinatura', body, [
      { label: 'Salvar', class: 'btn-primary', onclick: `App.salvarAssinatura(${a ? a.id : 'null'})` },
      { label: 'Cancelar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ]);

    atualizarPreviaFrequencia();
  }

  // "Trimestral — uma cobrança a cada 3 meses, começando em 01/03/2026."
  function atualizarPreviaFrequencia() {
    const el = document.getElementById('assFreqPrevia');
    if (!el) return;

    const campoN = document.getElementById('assFreqN');
    const campoUnidade = document.getElementById('assFreqUnidade');
    const n = parseInt(campoN ? campoN.value : '', 10);
    const unidade = campoUnidade ? campoUnidade.value : 'mes';

    if (!n || n < 1 || n > FREQ_MAX) {
      el.textContent = `Escolha um número de 1 a ${FREQ_MAX}.`;
      return;
    }

    const freq = normalizarFrequencia({ n, unidade });
    const nome = freqNome(freq);
    const campoVenc = document.getElementById('assVencimento');
    const venc = campoVenc ? campoVenc.value : '';
    el.textContent = `${nome ? nome + ' — ' : ''}uma cobrança a cada ${freqIntervalo(freq)}` +
      (venc ? `, começando em ${fmtDate(venc)}` : '') + '.';
  }

  function salvarAssinatura(id) {
    const devedorId = parseInt(document.getElementById('assDevedor').value, 10);
    const nome = document.getElementById('assNome').value.trim();
    const valor = parseFloat(document.getElementById('assValor').value);
    const freqNumero = parseInt(document.getElementById('assFreqN').value, 10);
    const freqUnidade = document.getElementById('assFreqUnidade').value;
    const primeiroVencimento = document.getElementById('assVencimento').value;
    const ativa = document.getElementById('assAtiva').checked;

    if (!devedorId) {
      toast('Selecione o devedor.', 'danger');
      return;
    }
    if (!nome) {
      toast('Dê um nome à assinatura (ex: Spotify).', 'danger');
      return;
    }
    if (!valor || valor <= 0) {
      toast('Informe o valor da cobrança.', 'danger');
      return;
    }
    if (!freqNumero || freqNumero < 1 || freqNumero > FREQ_MAX) {
      toast(`Informe um número de 1 a ${FREQ_MAX} — a cada quantos dias, meses ou anos a cobrança se repete.`, 'danger');
      return;
    }
    if (!primeiroVencimento) {
      toast('Informe o primeiro vencimento.', 'danger');
      return;
    }

    const frequencia = normalizarFrequencia({ n: freqNumero, unidade: freqUnidade });

    // Primeiro vencimento no passado lança todas as cobranças retroativas de uma
    // vez: pergunta antes. Cancelar mantém o formulário aberto para corrigir a data.
    const atual = id ? getAssinatura(id) : null;
    const candidata = {
      id: id || 'nova',
      ativa,
      frequencia,
      primeiro_vencimento: primeiroVencimento,
      periodos_ignorados: atual ? atual.periodos_ignorados : []
    };
    const atrasadas = periodosParaGerar(candidata).filter(x => x.venc < todayStr());
    if (atrasadas.length) {
      const devedor = getDevedor(devedorId);
      const soma = valor * atrasadas.length;
      const aviso = `O primeiro vencimento (${fmtDate(primeiroVencimento)}) está no passado.\n\n` +
        `Repetição: ${freqLabel(frequencia)}.\n\n` +
        `Ao salvar, ${atrasadas.length} cobrança(s) já vencidas serão lançadas de uma vez para ` +
        `${devedor ? devedor.nome : 'o devedor'} — de ${fmtDate(atrasadas[0].venc)} a ` +
        `${fmtDate(atrasadas[atrasadas.length - 1].venc)}, somando ${fmtBRL(soma)}.\n\n` +
        `Salvar assim mesmo? (Cancelar deixa o formulário aberto para você corrigir a data.)`;
      if (!confirm(aviso)) return;
    }

    if (id) {
      const a = getAssinatura(id);
      if (!a) return;
      a.devedor_id = devedorId;
      a.nome = nome;
      a.valor = valor;
      a.frequencia = frequencia;
      a.primeiro_vencimento = primeiroVencimento;
      a.ativa = ativa;
      registrarEvento('assinatura_editada', { devedor_id: devedorId, detalhe: `${nome} — ${fmtBRL(valor)} — ${freqLabel(frequencia)}` });
      save();
      closeModal();
    } else {
      listaAssinaturas().push({
        id: nextId('assinaturas'),
        devedor_id: devedorId,
        nome,
        valor,
        frequencia,
        primeiro_vencimento: primeiroVencimento,
        periodo_atual: 0,
        ativa
      });
      registrarEvento('assinatura_criada', { devedor_id: devedorId, detalhe: `${nome} — ${fmtBRL(valor)} — ${freqLabel(frequencia)}` });
      save();
      closeModal();
    }

    // Lança já a primeira cobrança (ou todas as atrasadas confirmadas acima).
    const criadas = gerarCobrancasAssinatura();
    toast(`${id ? 'Assinatura atualizada' : 'Assinatura criada'}!${criadas ? ` ${criadas} cobrança(s) lançada(s).` : ''}`, 'success');
    navigateTo('emprestimos');
  }

  // Fura a regra do dia: cria a próxima cobrança agora (útil para lançar o
  // mês antes do vencimento ou para conferir o fluxo).
  function gerarCobrancaAssinaturaAgora(id) {
    const a = getAssinatura(id);
    if (!a) return;

    const periodo = proximoPeriodoAssinatura(a);
    const venc = criarCobrancaAssinatura(a, periodo);
    a.periodo_atual = proximoPeriodoAssinatura(a);
    save();
    toast(`Cobrança de ${fmtBRL(a.valor)} gerada para ${fmtDate(venc)}.`, 'success');
    navigateTo('emprestimos');
  }

  function excluirAssinatura(id) {
    const a = getAssinatura(id);
    if (!a) return;

    const geradas = db.emprestimos.filter(e => e.origem === 'assinatura' && e.assinatura_id === id).length;
    if (!confirm(`Excluir a assinatura "${a.nome}"?\n\nAs ${geradas} cobrança(s) já geradas continuam como empréstimos (inclusive as pagas).`)) return;

    db.assinaturas = listaAssinaturas().filter(x => x.id !== id);
    registrarEvento('assinatura_excluida', { devedor_id: a.devedor_id, detalhe: a.nome });
    save();
    toast('Assinatura excluída.', 'success');
    navigateTo('emprestimos');
  }

  // ============================================================
  // Cobranças
  // ============================================================

  function renderCobrancas() {
    const el = document.getElementById('page-cobrancas');
    if (!el) return;

    const todasParcelasAbertas = [];
    db.emprestimos.forEach(e => {
      (e.parcelas || []).forEach(p => {
        if (!parcelaQuitada(p)) {
          todasParcelasAbertas.push({
            emprestimo_id: e.id,
            devedor_id: e.devedor_id,
            numero: p.numero,
            amount: faltaCentavos(p) / 100,
            valorOriginal: p.amount,
            recebido: recebidoCentavos(p) / 100,
            parcial: recebidoCentavos(p) > 0,
            due_date: p.due_date
          });
        }
      });
    });

    const ordenado = todasParcelasAbertas.sort((a, b) => a.due_date.localeCompare(b.due_date));

    const rows = ordenado.map(p => {
      const devedor = getDevedor(p.devedor_id);
      const emprestimo = getEmprestimo(p.emprestimo_id);
      const isHoje = p.due_date === todayStr();
      const isAtrasado = p.due_date < todayStr();
      const statusClass = isAtrasado ? 'badge-atrasado' : (isHoje ? 'badge-pendente' : 'badge-avencer');
      const statusText = isHoje ? 'Hoje' : (isAtrasado ? 'Atrasado' : 'A vencer');

      return `
        <tr>
          <td>${devedor ? esc(devedor.nome) : '—'}</td>
          <td>${emprestimo ? esc(emprestimo.descricao) : '—'}</td>
          <td>${p.numero}ª</td>
          <td class="text-success">${fmtBRL(p.amount)}</td>
          <td>${getVencimentoEmTexto(p)}</td>
          <td><span class="badge ${statusClass}">${statusText}</span></td>
          <td>
            <button class="btn btn-sm btn-outline" onclick="App.registrarPagamento(${p.emprestimo_id}, ${p.numero})" title="Registrar pagamento">
              <i class="bi bi-check-lg me-1"></i>Pago
            </button>
            <button class="btn btn-sm btn-outline" onclick="App.abrirCobranca(${p.emprestimo_id}, ${p.numero})" title="Lembrete">
              <i class="bi bi-chat-dots-fill me-1"></i>Lembrete
            </button>
          </td>
        </tr>
      `;
    }).join('');

    const hoje = todayStr();
    const semanaStr = dateStrPlusDays(7);

    const nestaSemanana = ordenado.filter(p => p.due_date >= hoje && p.due_date <= semanaStr);
    const atrasados = ordenado.filter(p => p.due_date < hoje);
    const cobrancasDevedor = getDevedoresComCobranca();

    el.innerHTML = `
      <h2 class="mb-3">Cobranças</h2>
      <div class="d-flex justify-content-end gap-2 mb-3 flex-wrap">
        <button class="btn btn-outline" onclick="App.abrirMensagens()">
          <i class="bi bi-chat-square-text me-1"></i>Editar mensagens
        </button>
        <button class="btn btn-outline" onclick="App.enviarCobrancaAtrasados()">
          <i class="bi bi-telegram me-1"></i>Cobrar atrasados no Telegram
        </button>
        <button class="btn btn-outline" onclick="App.adicionarAoCalendario()" title="Baixar um arquivo .ics com todos os vencimentos em aberto">
          <i class="bi bi-calendar-plus me-1"></i>Adicionar ao calendário
        </button>
      </div>
      <div class="row g-3 mb-4">
        <div class="col-md-4">
          <div class="stat-card stat-danger">
            <div class="stat-label">Atrasados</div>
            <div class="stat-value">${atrasados.length}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card stat-warning">
            <div class="stat-label">Nesta semana</div>
            <div class="stat-value">${nestaSemanana.length}</div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="stat-card stat-info">
            <div class="stat-label">Total a receber</div>
            <div class="stat-value">${fmtBRL(ordenado.reduce((s, p) => s + p.amount, 0))}</div>
          </div>
        </div>
      </div>
      <h4 class="mb-3">Cobrar por devedor</h4>
      <p class="small text-muted mb-2">Uma mensagem só, com todas as parcelas em aberto da pessoa — vencidas e a vencer — e o total no fim.</p>
      <div class="table-container mb-4">
        <table class="table">
          <thead>
            <tr>
              <th>Devedor</th>
              <th>Em aberto</th>
              <th>Vencidas</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody>
            ${cobrancasDevedor.length ? cobrancasDevedor.map(c => `
              <tr>
                <td>${esc(c.nome)}</td>
                <td>${fmtBRL(c.total)} <span class="small text-muted">(${c.itens.length} ${c.itens.length === 1 ? 'parcela' : 'parcelas'})</span></td>
                <td>${c.vencidas ? `<span class="badge badge-atrasado">${c.vencidas}</span>` : '—'}</td>
                <td>
                  <button class="btn btn-sm btn-outline" onclick="App.abrirCobrancaDevedor(${c.devedor_id})" title="Cobrar tudo numa mensagem só">
                    <i class="bi bi-whatsapp me-1"></i>Cobrar no WhatsApp
                  </button>
                </td>
              </tr>
            `).join('') : '<tr><td colspan="4" class="text-center">Nada em aberto para cobrar</td></tr>'}
          </tbody>
        </table>
      </div>
      <h4 class="mb-3">Atrasados</h4>
      <div class="table-container mb-4">
        <table class="table">
          <thead>
            <tr>
              <th>Devedor</th>
              <th>Empréstimo</th>
              <th>Parcela</th>
              <th>Valor</th>
              <th>Vencimento</th>
              <th>Situação</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody>
            ${atrasados.map(p => {
              const devedor = getDevedor(p.devedor_id);
              const emprestimo = getEmprestimo(p.emprestimo_id);
              return `
                <tr>
                  <td>${devedor ? esc(devedor.nome) : '—'}</td>
                  <td>${emprestimo ? esc(emprestimo.descricao) : '—'}</td>
                  <td>${p.numero}ª</td>
                  <td class="text-danger">${fmtBRL(p.amount)}${p.parcial ? `<br><span class="badge badge-avencer">Parcial ${fmtBRL(p.recebido)} de ${fmtBRL(p.valorOriginal)}</span>` : ''}</td>
                  <td>${getVencimentoEmTexto(p)}</td>
                  <td><span class="badge badge-atrasado">Atrasado</span></td>
                  <td>
                    <button class="btn btn-sm btn-outline" onclick="App.registrarPagamento(${p.emprestimo_id}, ${p.numero})" title="Registrar pagamento">
                      <i class="bi bi-check-lg me-1"></i>Pago
                    </button>
                    <button class="btn btn-sm btn-outline" onclick="App.abrirCobranca(${p.emprestimo_id}, ${p.numero})" title="Lembrete">
                      <i class="bi bi-chat-dots-fill me-1"></i>Lembrete
                    </button>
                  </td>
                </tr>
              `;
            }).join('') || '<tr><td colspan="7" class="text-center">Nenhum atrasado.</td></tr>'}
          </tbody>
        </table>
      </div>
      <h4 class="mb-3">Próximos 7 dias</h4>
      <div class="table-container">
        <table class="table">
          <thead>
            <tr>
              <th>Devedor</th>
              <th>Empréstimo</th>
              <th>Parcela</th>
              <th>Valor</th>
              <th>Vencimento</th>
              <th>Situação</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody>
            ${nestaSemanana.map(p => {
              const devedor = getDevedor(p.devedor_id);
              const emprestimo = getEmprestimo(p.emprestimo_id);
              const isHoje = p.due_date === hoje;
              const statusClass = isHoje ? 'badge-pendente' : 'badge-avencer';
              const statusText = isHoje ? 'Hoje' : 'A vencer';
              return `
                <tr>
                  <td>${devedor ? esc(devedor.nome) : '—'}</td>
                  <td>${emprestimo ? esc(emprestimo.descricao) : '—'}</td>
                  <td>${p.numero}ª</td>
                  <td class="text-success">${fmtBRL(p.amount)}${p.parcial ? `<br><span class="badge badge-avencer">Parcial ${fmtBRL(p.recebido)} de ${fmtBRL(p.valorOriginal)}</span>` : ''}</td>
                  <td>${getVencimentoEmTexto(p)}</td>
                  <td><span class="badge ${statusClass}">${statusText}</span></td>
                  <td>
                    <button class="btn btn-sm btn-outline" onclick="App.registrarPagamento(${p.emprestimo_id}, ${p.numero})" title="Registrar pagamento">
                      <i class="bi bi-check-lg me-1"></i>Pago
                    </button>
                    <button class="btn btn-sm btn-outline" onclick="App.abrirCobranca(${p.emprestimo_id}, ${p.numero})" title="Lembrete">
                      <i class="bi bi-chat-dots-fill me-1"></i>Lembrete
                    </button>
                  </td>
                </tr>
              `;
            }).join('') || '<tr><td colspan="7" class="text-center">Nada para esta semana.</td></tr>'}
          </tbody>
        </table>
      </div>
    `;
  }

  function abrirCobranca(emprestimoId, parcelaNumero) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;

    const p = (e.parcelas || []).find(p => p.numero === parcelaNumero);
    if (!p) return;

    const mensagem = getCobrancasMensagem(p, emprestimoId);
    const devedor = getDevedor(e.devedor_id);
    const numeroDevedor = normalizarTelefone(devedor && (devedor.whatsapp || devedor.telefone));

    const body = `
      <div class="mb-3">
        <strong>Devedor:</strong> ${devedor ? esc(devedor.nome) : '—'}
      </div>
      <div class="mb-3">
        <strong>Descrição:</strong> ${esc(e.descricao || '—')}
      </div>
      <div class="mb-3">
        <strong>Parcela ${p.numero}ª:</strong> ${fmtBRL(faltaCentavos(p) / 100)} — Vencimento: ${getVencimentoEmTexto(p)}
        ${recebidoCentavos(p) > 0 ? `<div class="small text-warning">Pagamento parcial: já recebido ${fmtBRL(recebidoCentavos(p) / 100)} de ${fmtBRL(p.amount)}.</div>` : ''}
      </div>
      <div class="d-flex justify-content-between align-items-center mt-4 mb-2">
        <h5 class="mb-0">Modelo de mensagem</h5>
        <button class="btn btn-sm btn-outline" onclick="App.editarMensagens()">
          <i class="bi bi-pencil me-1"></i>Editar
        </button>
      </div>
      <div class="mb-2">
        <strong>WhatsApp:</strong>
        <div class="input-group mb-2">
          <input type="text" id="cobWhats" class="form-control" value="${esc(mensagem.whats)}" readonly>
          <button class="btn btn-outline" onclick="App.copiarTexto('cobWhats')" title="Copiar">
            <i class="bi bi-clipboard me-1"></i>Copiar
          </button>
        </div>
        <div class="small mb-2 ${numeroDevedor ? 'text-muted' : 'text-warning'}">
          ${numeroDevedor
            ? `Abrir no seu WhatsApp, na conversa de +${numeroDevedor}`
            : 'Devedor sem WhatsApp/telefone cadastrado: o WhatsApp vai pedir para você escolher o contato.'}
        </div>
        <div class="d-flex gap-2 flex-wrap">
          <button class="btn btn-primary" onclick="App.abrirWhatsAppCobranca(${emprestimoId}, ${parcelaNumero})">
            <i class="bi bi-whatsapp me-1"></i>Abrir WhatsApp
          </button>
          <button class="btn btn-outline" onclick="App.enviarCobrancaTelegram(${emprestimoId}, ${parcelaNumero})">
            <i class="bi bi-telegram me-1"></i>Enviar pro meu Telegram
          </button>
        </div>
      </div>
      <div>
        <strong>Email:</strong>
        <div class="input-group mb-2">
          <input type="text" id="cobAssunto" class="form-control" value="${esc(mensagem.email.subject)}" readonly>
          <button class="btn btn-outline" onclick="App.copiarTexto('cobAssunto')" title="Copiar">
            <i class="bi bi-clipboard me-1"></i>Copiar
          </button>
        </div>
        <div class="input-group">
          <textarea id="cobCorpo" class="form-control" rows="3" readonly>${esc(mensagem.email.body)}</textarea>
          <button class="btn btn-outline" onclick="App.copiarTexto('cobCorpo')" title="Copiar">
            <i class="bi bi-clipboard me-1"></i>Copiar
          </button>
        </div>
        <input type="hidden" id="cobEmailDestino" value="${esc(devedor && devedor.email ? devedor.email : '')}">
        <button class="btn btn-primary mt-2" onclick="App.abrirEmailCobranca()">
          <i class="bi bi-envelope me-1"></i>Abrir Email
        </button>
      </div>
    `;
    showModal(`Cobrança: ${e.descricao || '—'}`, body, [
      { label: 'Registrar como pago', class: 'btn-success', onclick: `App.registrarPagamento(${emprestimoId}, ${parcelaNumero})` },
      { label: 'Fechar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ]);
  }

  // Deixa o número no formato que o wa.me espera: só dígitos, com DDI.
  // "(11) 98765-4321" -> "5511987654321"; "+55 11 98765-4321" -> "5511987654321".
  function normalizarTelefone(numero) {
    if (!numero) return '';
    let digitos = String(numero).replace(/\D/g, '');
    digitos = digitos.replace(/^0+/, '');
    if (!digitos) return '';
    // 10 ou 11 dígitos = DDD + número, sem DDI: assume Brasil.
    if (digitos.length === 10 || digitos.length === 11) digitos = '55' + digitos;
    return digitos.length >= 12 ? digitos : '';
  }

  // Monta a cobrança de novo (em vez de passar o texto pelo HTML) e abre o WhatsApp.
  function abrirWhatsAppCobranca(emprestimoId, parcelaNumero) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;
    const p = (e.parcelas || []).find(p => p.numero === parcelaNumero);
    if (!p) return;

    const devedor = getDevedor(e.devedor_id);
    const numero = normalizarTelefone(devedor && (devedor.whatsapp || devedor.telefone));
    abrirWhatsApp(getCobrancasMensagem(p, emprestimoId).whats, numero);
  }

  // Cobrança consolidada por devedor: uma mensagem só com todas as parcelas
  // em aberto daquela pessoa. Antes, quem tinha 3 parcelas atrasadas recebia
  // 3 mensagens separadas (uma por parcela).
  function getCobrancasAbertasDevedor(devedorId) {
    const itens = [];
    db.emprestimos.filter(e => e.devedor_id === devedorId).forEach(e => {
      (e.parcelas || []).forEach(p => {
        const falta = faltaCentavos(p);
        if (!falta || !p.due_date) return;
        itens.push({
          emprestimo_id: e.id,
          descricao: e.descricao || 'empréstimo',
          numero: p.numero,
          falta: falta / 100,
          parcial: recebidoCentavos(p) > 0,
          due_date: p.due_date
        });
      });
    });
    // Data crescente: as vencidas vêm em cima, como na tela de Cobranças.
    itens.sort((a, b) => a.due_date.localeCompare(b.due_date) || a.numero - b.numero);
    return itens;
  }

  function linhaCobrancaDevedor(item) {
    const valor = fmtBRL(item.falta).replace(/\u00a0/g, ' ');
    const venc = fmtDate(item.due_date);
    const parcela = `${item.numero}ª parcela de ${item.descricao}${item.parcial ? ' (parcial)' : ''}`;
    const hoje = todayStr();
    if (item.due_date < hoje) {
      const dias = diasDeAtraso(item.due_date);
      return `• ${valor} — ${parcela} — venceu em ${venc} (${dias} ${dias === 1 ? 'dia' : 'dias'} de atraso)`;
    }
    if (item.due_date === hoje) return `• ${valor} — ${parcela} — vence hoje (${venc})`;
    return `• ${valor} — ${parcela} — vence em ${venc}`;
  }

  // Fila de cobrança: primeiro quem tem mais parcela vencida, depois o maior
  // total em aberto. Devedor sem nada aberto não entra.
  function getDevedoresComCobranca() {
    const lista = [];
    db.devedores.forEach(d => {
      const itens = getCobrancasAbertasDevedor(d.id);
      if (!itens.length) return;
      lista.push({
        devedor_id: d.id,
        nome: d.nome,
        itens,
        total: itens.reduce((s, x) => s + x.falta, 0),
        vencidas: itens.filter(x => x.due_date < todayStr()).length
      });
    });
    return lista.sort((a, b) => (b.vencidas - a.vencidas) || (b.total - a.total) || String(a.nome).localeCompare(String(b.nome), 'pt-BR'));
  }

  function getCobrancaDevedorMensagem(devedorId) {
    const d = getDevedor(devedorId);
    if (!d) return '';
    const itens = getCobrancasAbertasDevedor(devedorId);
    if (!itens.length) return '';
    const total = itens.reduce((s, x) => s + x.falta, 0);
    return aplicarModelo(getModelos().cobrancaDevedor, {
      nome: d.nome,
      quantidade: String(itens.length),
      lista: itens.map(linhaCobrancaDevedor).join('\n'),
      total: fmtBRL(total).replace(/\u00a0/g, ' ')
    });
  }

  function abrirCobrancaDevedor(devedorId) {
    const d = getDevedor(devedorId);
    if (!d) return;

    const mensagem = getCobrancaDevedorMensagem(devedorId);
    if (!mensagem) {
      toast('Nada em aberto para cobrar deste devedor.', 'info');
      return;
    }

    const itens = getCobrancasAbertasDevedor(devedorId);
    const total = itens.reduce((s, x) => s + x.falta, 0);
    const numeroDevedor = normalizarTelefone(d.whatsapp || d.telefone);

    const body = `
      <div class="mb-3">
        <strong>Devedor:</strong> ${esc(d.nome)}
      </div>
      <div class="mb-3">
        <strong>Em aberto:</strong> ${itens.length} ${itens.length === 1 ? 'parcela' : 'parcelas'} — ${fmtBRL(total)}
      </div>
      <ul class="small mb-4">
        ${itens.map(x => `<li>${esc(fmtBRL(x.falta))} — ${x.numero}ª parcela de ${esc(x.descricao)} — ${esc(fmtDate(x.due_date))}${x.due_date < todayStr() ? ' <span class="badge badge-atrasado">Atrasada</span>' : ''}</li>`).join('')}
      </ul>
      <div class="d-flex justify-content-between align-items-center mb-2">
        <h5 class="mb-0">Modelo de mensagem</h5>
        <button class="btn btn-sm btn-outline" onclick="App.editarMensagens()">
          <i class="bi bi-pencil me-1"></i>Editar
        </button>
      </div>
      <textarea id="cobrancaDevedorTexto" class="form-control" rows="8" readonly>${esc(mensagem)}</textarea>
      <div class="small mt-2 ${numeroDevedor ? 'text-muted' : 'text-warning'}">
        ${numeroDevedor
          ? `Abrir no seu WhatsApp, na conversa de +${numeroDevedor}`
          : 'Devedor sem WhatsApp/telefone cadastrado: o WhatsApp vai pedir para você escolher o contato.'}
      </div>
    `;

    abrirDepoisDoModalAtual(() => showModal(`Cobrar ${d.nome}`, body, [
      { label: '<i class="bi bi-whatsapp me-1"></i>Abrir WhatsApp', class: 'btn-primary', onclick: `App.abrirWhatsAppCobrancaDevedor(${devedorId})` },
      { label: '<i class="bi bi-clipboard me-1"></i>Copiar', class: 'btn-outline', onclick: 'App.copiarTexto(\'cobrancaDevedorTexto\')' },
      { label: 'Fechar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ]));
  }

  function abrirWhatsAppCobrancaDevedor(devedorId) {
    const mensagem = getCobrancaDevedorMensagem(devedorId);
    if (!mensagem) return;
    const d = getDevedor(devedorId);
    abrirWhatsApp(mensagem, d && (d.whatsapp || d.telefone));
  }

  // Extrato do devedor: todos os recebimentos, de todos os empréstimos dele,
  // numa linha do tempo só. Responde "quanto eu já te paguei" sem abrir
  // empréstimo por empréstimo. Parcela antiga (sem `pagamentos`) entra como um
  // recebimento único no `paid_date`, igual ao que `recebidoCentavos` soma.
  function getExtratoDevedor(devedorId) {
    const itens = [];
    db.emprestimos.filter(e => e.devedor_id === devedorId).forEach(e => {
      (e.parcelas || []).forEach(p => {
        const lista = Array.isArray(p.pagamentos) && p.pagamentos.length
          ? p.pagamentos.map(x => ({ ts: Number(x && x.ts) || 0, centavos: Number(x && x.centavos) || 0 }))
          : (p.pago ? [{ ts: tsDeDataIso(p.paid_date), centavos: Math.round((Number(p.amount) || 0) * 100) }] : []);
        lista.forEach(x => {
          if (x.centavos <= 0) return;
          itens.push({
            ts: x.ts,
            data: isoDeTs(x.ts),
            centavos: x.centavos,
            emprestimo_id: e.id,
            descricao: e.descricao || 'empréstimo',
            numero: p.numero
          });
        });
      });
    });
    // Mais recente em cima, como extrato de banco.
    itens.sort((a, b) => b.ts - a.ts);
    return itens;
  }

  function getExtratoMensagem(devedorId) {
    const d = getDevedor(devedorId);
    if (!d) return '';

    const itens = getExtratoDevedor(devedorId);
    if (!itens.length) return '';

    const totalCentavos = itens.reduce((s, x) => s + x.centavos, 0);
    const balance = getDevedorBalance(devedorId);
    // fmtBRL usa espaço não separável (NBSP): normalizar para o texto do
    // WhatsApp não sair com espaço estranho.
    const brl = v => fmtBRL(v).replace(/\u00a0/g, ' ');

    return aplicarModelo(getModelos().extratoDevedor, {
      nome: d.nome || '',
      quantidade: String(itens.length),
      total: brl(totalCentavos / 100),
      saldo: brl(balance.aberto),
      lista: itens.map(x => `• ${fmtDate(x.data)} — ${brl(x.centavos / 100)} — ${x.numero}ª parcela de ${x.descricao}`).join('\n')
    });
  }

  function abrirExtratoDevedor(devedorId) {
    const d = getDevedor(devedorId);
    if (!d) return;

    const itens = getExtratoDevedor(devedorId);
    if (!itens.length) {
      toast('Nenhum recebimento registrado deste devedor.', 'info');
      return;
    }

    const total = itens.reduce((s, x) => s + x.centavos, 0) / 100;
    const balance = getDevedorBalance(devedorId);
    // O texto vai no campo (e os botões leem o campo por id), nunca dentro do
    // onclick: quebra de linha ou aspas no nome/descrição mataria o botão.
    const body = `
      <div class="mb-3">
        <strong>Recebimentos:</strong> ${itens.length} — <strong>Total pago:</strong> ${fmtBRL(total)}
        ${balance.aberto > 0 ? ` — <strong>Em aberto:</strong> ${fmtBRL(balance.aberto)}` : ''}
      </div>
      <div class="table-container mb-4">
        <table class="table">
          <thead>
            <tr><th>Data</th><th>Valor</th><th>Empréstimo</th></tr>
          </thead>
          <tbody>
            ${itens.map(x => `
              <tr>
                <td>${fmtDate(x.data)}</td>
                <td>${fmtBRL(x.centavos / 100)}</td>
                <td>${x.numero}ª parcela de ${esc(x.descricao)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
      <div class="d-flex justify-content-between align-items-center mb-2">
        <h5 class="mb-0">Modelo de mensagem</h5>
        <button class="btn btn-sm btn-outline" onclick="App.editarMensagens()">
          <i class="bi bi-pencil me-1"></i>Editar
        </button>
      </div>
      <textarea id="extratoTexto" class="form-control" rows="8" readonly>${esc(getExtratoMensagem(devedorId))}</textarea>
    `;

    abrirDepoisDoModalAtual(() => showModal(`Extrato: ${d.nome}`, body, [
      { label: '<i class="bi bi-whatsapp me-1"></i>Abrir WhatsApp', class: 'btn-primary', onclick: `App.abrirWhatsAppExtrato(${devedorId})` },
      { label: '<i class="bi bi-clipboard me-1"></i>Copiar', class: 'btn-outline', onclick: 'App.copiarTexto(\'extratoTexto\')' },
      { label: 'Fechar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ]));
  }

  function abrirWhatsAppExtrato(devedorId) {
    const mensagem = getExtratoMensagem(devedorId);
    if (!mensagem) return;
    const d = getDevedor(devedorId);
    abrirWhatsApp(mensagem, d && (d.whatsapp || d.telefone));
  }

  // Recibo do pagamento: texto pronto para mandar ao devedor, que evita o
  // desgaste do "eu já paguei". Derivado do banco na hora, nunca guardado:
  // reabrir meses depois mostra o saldo atual, não um valor velho.
  function getReciboMensagem(emprestimoId, parcelaNumero) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return '';

    const p = (e.parcelas || []).find(p => p.numero === parcelaNumero);
    if (!p || recebidoCentavos(p) <= 0) return '';

    const devedor = getDevedor(e.devedor_id);
    const nome = devedor ? devedor.nome : '';
    // O recibo é do que já entrou NA PARCELA, não do último lançamento: quem
    // recebeu 80 num dia e 20 no outro tem direito a um comprovante de 100
    // (antes saía só "Recebi R$ 20,00", parecendo que faltava tudo).
    const lista = Array.isArray(p.pagamentos) ? p.pagamentos : [];
    const valorCentavos = recebidoCentavos(p);
    // fmtBRL usa espaço não separável (NBSP) depois do "R$": normalizar para
    // o texto colado no WhatsApp não sair com espaço estranho.
    const valor = fmtBRL(valorCentavos / 100).replace(/\u00a0/g, ' ');
    // Datas de cada recebimento (sem repetir o mesmo dia). Parcela antiga, sem
    // a lista, cai no `paid_date`.
    const datas = lista.length
      ? [...new Set(lista.map(x => isoDeTs(x.ts)).filter(Boolean))].map(iso => fmtDate(iso))
      : [fmtDate(p.paid_date || todayStr())];
    const dataPagto = datas.length > 1
      ? `${datas.slice(0, -1).join(', ')} e ${datas[datas.length - 1]}`
      : datas[0];
    const descricao = e.descricao || 'empréstimo';
    const falta = faltaCentavos(p) / 100;
    const aberto = (e.parcelas || []).reduce((s, x) => s + faltaCentavos(x) / 100, 0);
    const desconto = descontoCentavos(p);
    const referencia = falta > 0
      ? `referente a um abatimento da ${p.numero}ª parcela de ${descricao} (faltam ${fmtBRL(falta).replace(/\u00a0/g, ' ')} dessa parcela)`
      : `referente à ${p.numero}ª parcela de ${descricao}`
        + (desconto > 0 ? ` (acordo: ${fmtBRL(desconto / 100).replace(/\u00a0/g, ' ')} perdoados)` : '');
    const saldoTexto = fmtBRL(aberto).replace(/\u00a0/g, ' ');
    const modelos = getModelos();

    const vars = {
      nome,
      valor,
      data_pagamento: dataPagto,
      parcela: `${p.numero}ª`,
      descricao,
      falta: fmtBRL(falta).replace(/\u00a0/g, ' '),
      referencia,
      // {saldo} já vem com a frase inteira (saldo em aberto ou quitado), para
      // as duas situações continuarem editáveis separadamente.
      saldo: aberto > 0
        ? aplicarModelo(modelos.reciboSaldo, { saldo: saldoTexto, nome })
        : aplicarModelo(modelos.reciboQuitado, { nome, descricao })
    };

    return aplicarModelo(modelos.recibo, vars);
  }

  function abrirRecibo(emprestimoId, parcelaNumero) {
    const recibo = getReciboMensagem(emprestimoId, parcelaNumero);
    if (!recibo) {
      toast('Só dá para gerar recibo de uma parcela que já recebeu algum valor.', 'warning');
      return;
    }

    // O texto vai no campo (e os botões leem o campo por id), nunca dentro do
    // onclick: quebra de linha ou aspas no nome/descrição mataria o botão.
    const body = `
      <p class="small text-muted mb-2">Mande como comprovante do que já foi pago.</p>
      <textarea id="reciboTexto" class="form-control" rows="5" readonly>${esc(recibo)}</textarea>
      <div class="d-flex gap-2 flex-wrap mt-3">
        <button class="btn btn-primary" onclick="App.abrirWhatsAppRecibo(${emprestimoId}, ${parcelaNumero})">
          <i class="bi bi-whatsapp me-1"></i>Abrir WhatsApp
        </button>
        <button class="btn btn-outline" onclick="App.copiarTexto('reciboTexto')">
          <i class="bi bi-clipboard me-1"></i>Copiar
        </button>
      </div>
    `;
    showModal('Recibo do pagamento', body, [
      { label: 'Editar mensagem', class: 'btn-outline', onclick: 'App.editarMensagens()' },
      { label: 'Fechar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ]);
  }

  function abrirWhatsAppRecibo(emprestimoId, parcelaNumero) {
    const recibo = getReciboMensagem(emprestimoId, parcelaNumero);
    if (!recibo) return;

    const e = getEmprestimo(emprestimoId);
    const devedor = e ? getDevedor(e.devedor_id) : null;
    abrirWhatsApp(recibo, devedor && (devedor.whatsapp || devedor.telefone));
  }

  // ============================================================
  // Modelos de mensagem (cobrança e recibo)
  // ============================================================
  const AJUDA_MODELOS = 'Cobrança: {nome}, {valor}, {vencimento} (ou {data}), {parcela}, {descricao}, {saldo}. ' +
    'Recibo: {nome}, {valor} (total recebido na parcela), {data_pagamento} (todas as datas quando houve mais de um recebimento), {parcela}, {descricao}, {falta}, {referencia}, {saldo}. ' +
    'Cobrança por devedor: {nome}, {lista} (uma linha por parcela em aberto), {total}, {quantidade}. ' +
    'Extrato: {nome}, {lista} (uma linha por recebimento), {total} (tudo o que já foi pago), {quantidade}, {saldo} (o que ainda está em aberto). ' +
    'O que estiver entre chaves é trocado pelos dados do empréstimo; o resto é o seu texto.';

  function campoModelo(id, rotulo, valor, linhas) {
    const campo = linhas
      ? `<textarea id="${id}" class="form-control" rows="${linhas}">${esc(valor)}</textarea>`
      : `<input type="text" id="${id}" class="form-control" value="${esc(valor)}">`;
    return `<div class="mb-3"><label class="form-label" for="${id}">${rotulo}</label>${campo}</div>`;
  }

  function abrirMensagens() {
    const m = getModelos();
    const body = `
      <p class="small text-muted mb-3">Escreva do seu jeito. As variáveis entre chaves são trocadas na hora de montar a mensagem; o resto vai como você escreveu.</p>
      <h6 class="mb-2">Cobrança</h6>
      ${campoModelo('msgCobWhats', 'WhatsApp', m.cobrancaWhats, 3)}
      ${campoModelo('msgCobAssunto', 'Assunto do e-mail', m.cobrancaAssunto, 0)}
      ${campoModelo('msgCobEmail', 'Corpo do e-mail', m.cobrancaEmail, 4)}
      ${campoModelo('msgCobDevedor', 'Cobrança por devedor (todas as parcelas em aberto)', m.cobrancaDevedor, 5)}
      <h6 class="mb-2 mt-4">Extrato</h6>
      ${campoModelo('msgExtratoDevedor', 'Extrato do devedor (tudo o que já foi pago)', m.extratoDevedor, 5)}
      <h6 class="mb-2 mt-4">Recibo</h6>
      ${campoModelo('msgRecibo', 'Mensagem do recibo', m.recibo, 5)}
      ${campoModelo('msgReciboSaldo', 'Frase do saldo em aberto', m.reciboSaldo, 0)}
      ${campoModelo('msgReciboQuitado', 'Frase quando o empréstimo é quitado', m.reciboQuitado, 0)}
      <p class="small text-muted mb-0">${esc(AJUDA_MODELOS)}</p>
    `;
    showModal('Mensagens', body, [
      { label: 'Restaurar padrão', class: 'btn-outline', onclick: 'App.restaurarMensagensPadrao()' },
      { label: 'Salvar', class: 'btn-primary', onclick: 'App.salvarMensagens()' },
      { label: 'Fechar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ]);
  }

  // Fecha o modal atual (cobrança/recibo) antes de abrir o editor: modal em
  // cima de modal prende o backdrop do Bootstrap.
  function editarMensagens() {
    closeModal();
    abrirDepoisDoModalAtual(abrirMensagens);
  }

  function restaurarMensagensPadrao() {
    Object.keys(MODELOS_CAMPOS).forEach(k => {
      const el = document.getElementById(MODELOS_CAMPOS[k]);
      if (el) el.value = MODELOS_PADRAO[k];
    });
    toast('Padrão restaurado nos campos. Clique em Salvar para gravar.', 'info');
  }

  function salvarMensagens() {
    const novo = {};
    Object.keys(MODELOS_CAMPOS).forEach(k => {
      const el = document.getElementById(MODELOS_CAMPOS[k]);
      novo[k] = el ? el.value : MODELOS_PADRAO[k];
    });
    // Mensagem principal vazia deixaria a cobrança/recibo em branco no WhatsApp.
    if (!novo.cobrancaWhats.trim() || !novo.recibo.trim()) {
      toast('A mensagem de cobrança e a do recibo não podem ficar vazias.', 'warning');
      return;
    }
    // Assunto e frases (saldo/quitado) em branco voltam ao padrão.
    Object.keys(MODELOS_PADRAO).forEach(k => {
      if (!novo[k] || !novo[k].trim()) novo[k] = MODELOS_PADRAO[k];
    });
    db.mensagens = novo;
    save();
    closeModal();
    toast('Mensagens salvas.', 'success');
  }

  // Mostrar um modal em cima do outro deixa o backdrop preso no Bootstrap:
  // espera o modal atual (cobrança/empréstimo) fechar antes de abrir o recibo.
  // Espera o modal aberto fechar antes de abrir outro: empilhar modais deixa o
  // backdrop preso no Bootstrap.
  function abrirDepoisDoModalAtual(fn) {
    const modalEl = document.getElementById('appModal');
    if (!modalEl || !modalEl.classList.contains('show')) {
      fn();
      return;
    }

    let feito = false;
    const abrir = () => {
      if (feito) return;
      feito = true;
      modalEl.removeEventListener('hidden.bs.modal', abrir);
      fn();
    };
    modalEl.addEventListener('hidden.bs.modal', abrir);
    setTimeout(abrir, 600); // rede de segurança se o evento não vier
  }

  function abrirReciboDepoisDoModal(emprestimoId, parcelaNumero) {
    abrirDepoisDoModalAtual(() => abrirRecibo(emprestimoId, parcelaNumero));
  }

  // Abre o WhatsApp (o seu, logado neste navegador) na conversa do devedor
  // com a mensagem já escrita. Sem número, abre o seletor de contato do WhatsApp.
  function abrirWhatsApp(mensagem, numero) {
    const texto = encodeURIComponent(mensagem);
    const tel = normalizarTelefone(numero);
    const url = tel ? `https://wa.me/${tel}?text=${texto}` : `https://wa.me/?text=${texto}`;
    window.open(url, '_blank');
  }

  function abrirEmail(subject, body, to) {
    const encodedSubject = encodeURIComponent(subject);
    const encodedBody = encodeURIComponent(body);
    const url = to ? `mailto:${to}?subject=${encodedSubject}&body=${encodedBody}` : `mailto:?subject=${encodedSubject}&body=${encodedBody}`;
    window.location.href = url;
  }

  // Lê o texto do próprio campo em vez de embutir a mensagem no onclick:
  // texto com quebra de linha ou aspas invalida o atributo e o botão morre mudo.
  function copiarTexto(id) {
    const el = document.getElementById(id);
    if (!el) return;
    const texto = el.value !== undefined ? el.value : el.textContent;
    navigator.clipboard.writeText(texto)
      .then(() => toast('Texto copiado.', 'success'))
      .catch(() => toast('Não foi possível copiar. Selecione o texto manualmente.', 'danger'));
  }

  function abrirEmailCobranca() {
    const assunto = document.getElementById('cobAssunto');
    const corpo = document.getElementById('cobCorpo');
    const destino = document.getElementById('cobEmailDestino');
    abrirEmail(assunto ? assunto.value : '', corpo ? corpo.value : '', destino ? destino.value.trim() : '');
  }

  // ============================================================
  // Telegram — o bot manda o lembrete pra você, que encaminha
  // ============================================================

  // Token e chat id ficam em chave própria (fora do db) para nunca
  // irem parar no backup exportado.
  const TELEGRAM_KEY = 'emprestimos_telegram';

  function getTelegramConfig() {
    try {
      return JSON.parse(localStorage.getItem(TELEGRAM_KEY)) || {};
    } catch (e) {
      return {};
    }
  }

  function saveTelegramConfig(cfg) {
    localStorage.setItem(TELEGRAM_KEY, JSON.stringify(cfg));
  }

  function telegramApi(token, method, params) {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return fetch(`https://api.telegram.org/bot${token}/${method}${query}`)
      .then(res => res.json())
      .then(data => {
        if (!data.ok) throw new Error(data.description || 'Falha na API do Telegram.');
        return data.result;
      });
  }

  function salvarTelegram() {
    const tokenEl = document.getElementById('tgToken');
    const chatEl = document.getElementById('tgChat');
    const token = tokenEl ? tokenEl.value.trim() : '';
    const chatId = chatEl ? chatEl.value.trim() : '';
    saveTelegramConfig({ token, chatId });
    toast(token && chatId ? 'Telegram configurado.' : 'Configuração salva (incompleta).', token && chatId ? 'success' : 'warning');
  }

  async function detectarChatId() {
    const tokenEl = document.getElementById('tgToken');
    const token = (tokenEl ? tokenEl.value : getTelegramConfig().token || '').trim();
    if (!token) {
      toast('Informe o token do bot primeiro.', 'danger');
      return;
    }
    try {
      const updates = await telegramApi(token, 'getUpdates');
      const comMensagem = (updates || []).filter(u => u.message && u.message.chat);
      const ultima = comMensagem[comMensagem.length - 1];
      if (!ultima) {
        toast('Nada encontrado. Abra o bot no Telegram e envie /start.', 'danger');
        return;
      }
      const chatId = String(ultima.message.chat.id);
      const chatEl = document.getElementById('tgChat');
      if (chatEl) chatEl.value = chatId;
      saveTelegramConfig({ token, chatId });
      toast(`Chat ID detectado: ${chatId}`, 'success');
    } catch (err) {
      toast('Erro no Telegram: ' + err.message, 'danger');
    }
  }

  // Diagnóstico: mostra, na tela, o que o Telegram está respondendo.
  // Serve para separar "token errado" de "mensagem não chegou no bot".
  async function diagnosticoTelegram() {
    const tokenEl = document.getElementById('tgToken');
    const token = (tokenEl ? tokenEl.value : getTelegramConfig().token || '').trim();
    const box = document.getElementById('tgDiag');
    const linhas = [];
    const escrever = () => {
      if (box) {
        box.classList.remove('d-none');
        box.textContent = linhas.join('\n');
      }
    };

    if (!token) {
      linhas.push('❌ Informe o token do bot no campo acima (ou clique em Salvar antes).');
      escrever();
      return;
    }

    linhas.push('Verificando...');
    escrever();
    linhas.length = 0;

    if (!/^\d+:[\w-]+$/.test(token)) {
      linhas.push('⚠️ O token não parece completo (formato esperado: 123456789:AA...). Se o Telegram responder "Unauthorized", recopie o token do @BotFather.');
    }

    const acrescentar = Date.now();

    // 1) Token válido? Qual é o bot?
    try {
      const me = await telegramApi(token, 'getMe', { _: acrescentar });
      linhas.push(`✅ Token válido. Bot: @${me.username} (${me.first_name})`);
    } catch (err) {
      linhas.push(`❌ Token recusado pelo Telegram: ${err.message}`);
      linhas.push('   Recopie o token do @BotFather (/mybots → API Token).');
      escrever();
      return;
    }

    // 2) Existe webhook desviando as mensagens?
    try {
      const info = await telegramApi(token, 'getWebhookInfo', { _: acrescentar });
      if (info.url) {
        linhas.push(`⚠️ Há um webhook configurado: ${info.url}`);
        linhas.push(`   As mensagens vão para esse endereço. Abra https://api.telegram.org/bot<SEU_TOKEN>/deleteWebhook para limpar.`);
      } else {
        linhas.push('✅ Sem webhook: as mensagens ficam na fila do bot.');
      }
    } catch (err) {
      linhas.push(`⚠️ Não foi possível checar o webhook: ${err.message}`);
    }

    // 3) Chegou alguma mensagem na fila?
    try {
      const updates = await telegramApi(token, 'getUpdates', { limit: 10, _: acrescentar }) || [];
      const comChat = updates.filter(u => u.message && u.message.chat);
      if (!comChat.length) {
        linhas.push('❌ Nenhuma mensagem na fila do bot.');
        linhas.push('   Abra o seu bot no Telegram (o @username mostrado acima) e mande /start.');
        linhas.push('   Confira se o bot aberto é realmente esse e não outro de nome parecido.');
      } else {
        linhas.push(`✅ ${comChat.length} mensagem(ns) na fila:`);
        const vistos = new Set();
        comChat.forEach(u => {
          const c = u.message.chat;
          if (vistos.has(c.id)) return;
          vistos.add(c.id);
          const nome = c.username ? '@' + c.username : [c.first_name, c.last_name].filter(Boolean).join(' ');
          const texto = (u.message.text || '').replace(/\s+/g, ' ').slice(0, 40);
          const descricao = texto || (u.message.sticker ? '[figurinha]' : u.message.photo ? '[foto]' : '[mensagem sem texto]');
          linhas.push(`   • chat ID ${c.id} — ${nome} — ${descricao}`);
        });
        const chatAtual = (document.getElementById('tgChat') || {}).value;
        if (chatAtual && !vistos.has(Number(chatAtual))) {
          linhas.push(`⚠️ O chat ID salvo (${chatAtual}) não é nenhum dos acima. Use "Detectar chat ID" ou corrija o campo.`);
        }
      }
    } catch (err) {
      linhas.push(`❌ Falha ao ler as mensagens: ${err.message}`);
    }

    escrever();
  }

  async function enviarTelegram(texto) {
    const cfg = getTelegramConfig();
    if (!cfg.token || !cfg.chatId) {
      throw new Error('Configure o bot do Telegram em Backup.');
    }
    await telegramApi(cfg.token, 'sendMessage', {
      chat_id: cfg.chatId,
      text: texto,
      disable_web_page_preview: 'true'
    });
  }

  async function enviarTesteTelegram() {
    try {
      await enviarTelegram('Teste do Controle de Empréstimos ✅');
      toast('Mensagem de teste enviada.', 'success');
    } catch (err) {
      toast('Falha no Telegram: ' + err.message, 'danger');
    }
  }

  async function enviarCobrancaTelegram(emprestimoId, parcelaNumero) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;
    const p = (e.parcelas || []).find(p => p.numero === parcelaNumero);
    if (!p) return;

    const mensagem = getCobrancasMensagem(p, emprestimoId);
    try {
      await enviarTelegram(mensagem.whats);
      toast('Lembrete enviado pro seu Telegram.', 'success');
    } catch (err) {
      toast('Falha no Telegram: ' + err.message, 'danger');
    }
  }

  // ============================================================
  // Backup automático no Telegram (1x por dia, só quando muda)
  // ============================================================

  // Guarda o que já foi enviado e os file_id dos últimos arquivos, para
  // restaurar sem baixar nada na mão. getUpdates não serve para listar esses
  // arquivos: ele traz o que o bot RECEBE, não o que ele enviou.
  function lerEstadoAuto() {
    try {
      const estado = JSON.parse(localStorage.getItem(AUTO_KEY)) || {};
      if (!Array.isArray(estado.arquivos)) estado.arquivos = [];
      return estado;
    } catch (e) {
      return { arquivos: [] };
    }
  }

  function gravarEstadoAuto(estado) {
    try {
      localStorage.setItem(AUTO_KEY, JSON.stringify(estado));
    } catch (e) {
      // Sem espaço: o backup manual continua disponível e o app não quebra.
    }
  }

  // Hash barato, só para saber se o banco mudou desde o último envio.
  function hashTexto(texto) {
    let h = 5381;
    for (let i = 0; i < texto.length; i++) h = ((h * 33) ^ texto.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  function statusBackupAuto() {
    const cfg = getTelegramConfig();
    if (!cfg.token || !cfg.chatId) return { texto: 'não configurado', classe: 'stat-warning' };
    const estado = lerEstadoAuto();
    if (estado.erro && estado.erroTs > (estado.ultimoTs || 0)) return { texto: 'falhou', classe: 'stat-danger' };
    if (!estado.ultimoTs) return { texto: 'nunca', classe: 'stat-danger' };
    const dias = diasDesde(estado.ultimoTs);
    const hora = new Date(estado.ultimoTs).toTimeString().slice(0, 5);
    const texto = dias === 0 ? `hoje ${hora}` : (dias === 1 ? `ontem ${hora}` : `há ${dias} dias`);
    return { texto, classe: dias <= 2 ? 'stat-success' : (dias <= 7 ? 'stat-warning' : 'stat-danger') };
  }

  function textoStatusAuto() {
    const cfg = getTelegramConfig();
    if (!cfg.token || !cfg.chatId) {
      return 'Preencha o token e o chat ID no card acima para o envio automático começar.';
    }
    const estado = lerEstadoAuto();
    const partes = [];
    partes.push(estado.ultimoTs ? `Último envio: ${fmtDataHora(estado.ultimoTs)}.` : 'Nenhum backup automático enviado ainda.');
    if (estado.erro && estado.erroTs > (estado.ultimoTs || 0)) {
      partes.push(`A última tentativa falhou: ${estado.erro}.`);
    }
    const total = (estado.arquivos || []).length;
    partes.push(total ? `${total} arquivo(s) enviado(s) e disponível(is) abaixo.` : 'Nenhum arquivo guardado para restaurar.');
    return partes.join(' ');
  }

  // sendDocument exige multipart; multipart/form-data é uma requisição CORS
  // "simples", então não dispara preflight e funciona também fora de servidor.
  async function telegramEnviarDocumento(cfg, json, dia) {
    // Nome curto de propósito: o chat do Telegram no celular corta nomes longos.
    const nome = nomeArquivoBackup(dia);
    const form = new FormData();
    form.append('chat_id', cfg.chatId);
    form.append('caption', `Backup de ${fmtDate(dia)} — ${db.devedores.length} devedor(es), ${db.emprestimos.length} empréstimo(s).`);
    form.append('document', new Blob([json], { type: 'application/json' }), nome);

    const resp = await fetch(`https://api.telegram.org/bot${cfg.token}/sendDocument`, { method: 'POST', body: form });
    const data = await resp.json();
    if (!data.ok) throw new Error(data.description || 'Falha ao enviar o arquivo.');
    return data.result;
  }

  let autoAgendado = false;
  let autoEnviando = false;

  // Chamado por save(): espera a ação terminar e junta saves seguidos.
  function agendarBackupAutomatico() {
    if (autoAgendado) return;
    autoAgendado = true;
    setTimeout(() => {
      autoAgendado = false;
      enviarBackupAutomatico().catch(() => { /* o erro fica registrado no estado */ });
    }, 2500);
  }

  async function enviarBackupAutomatico(forcar) {
    const cfg = getTelegramConfig();
    if (!cfg.token || !cfg.chatId) return false;
    // Banco vazio (primeiro uso ou dados apagados) não gera arquivo inútil.
    if (!db.devedores.length && !db.emprestimos.length) return false;
    if (autoEnviando) return false;

    const json = JSON.stringify(db);
    const hash = hashTexto(json);
    const estado = lerEstadoAuto();
    const hoje = todayStr();

    if (!forcar) {
      if (estado.ultimoDia === hoje) return false;   // já mandou hoje
      if (estado.ultimoHash === hash) return false;  // nada mudou desde o último envio
    }

    autoEnviando = true;
    try {
      const resultado = await telegramEnviarDocumento(cfg, json, hoje);
      const doc = (resultado && resultado.document) || {};
      const registro = {
        file_id: doc.file_id || '',
        nome: doc.file_name || nomeArquivoBackup(hoje),
        ts: Date.now(),
        tamanho: doc.file_size || json.length,
        devedores: db.devedores.length,
        emprestimos: db.emprestimos.length
      };
      estado.ultimoDia = hoje;
      estado.ultimoHash = hash;
      estado.ultimoTs = registro.ts;
      estado.erro = '';
      estado.erroTs = 0;
      estado.arquivos = [registro, ...(estado.arquivos || [])]
        .filter(a => a && a.file_id)
        .slice(0, AUTO_MAX_ARQUIVOS);
      gravarEstadoAuto(estado);
      atualizarStatusAuto();
      return true;
    } catch (err) {
      estado.erro = err.message;
      estado.erroTs = Date.now();
      gravarEstadoAuto(estado);
      atualizarStatusAuto();
      return false;
    } finally {
      autoEnviando = false;
    }
  }

  async function enviarBackupAutoAgora() {
    // Aproveita o clique para salvar o que estiver digitado nos campos do Telegram.
    const tokenEl = document.getElementById('tgToken');
    const chatEl = document.getElementById('tgChat');
    if (tokenEl && chatEl) {
      saveTelegramConfig({ token: tokenEl.value.trim(), chatId: chatEl.value.trim() });
    }
    const cfg = getTelegramConfig();
    if (!cfg.token || !cfg.chatId) {
      toast('Informe o token do bot e o seu chat ID.', 'danger');
      return;
    }
    if (!db.devedores.length && !db.emprestimos.length) {
      toast('Não há dados para enviar ainda.', 'warning');
      return;
    }
    toast('Enviando backup...', 'info');
    const ok = await enviarBackupAutomatico(true);
    if (ok) toast('Backup enviado pro seu Telegram.', 'success');
    else toast('Falha ao enviar: ' + (lerEstadoAuto().erro || 'erro desconhecido'), 'danger');
    if (paginaAtiva() === 'backup') navigateTo('backup');
  }

  async function restaurarBackupTelegram(fileId) {
    const cfg = getTelegramConfig();
    if (!cfg.token) {
      toast('Configure o token do bot no card acima.', 'danger');
      return;
    }
    const arquivo = lerEstadoAuto().arquivos.find(a => a.file_id === fileId);
    if (!arquivo) {
      toast('Backup não encontrado na lista.', 'danger');
      return;
    }
    if (!confirm(`Restaurar o backup enviado em ${fmtDataHora(arquivo.ts)}?\n\n${arquivo.devedores} devedor(es) e ${arquivo.emprestimos} empréstimo(s). Os dados atuais ficam nas versões anteriores.`)) return;

    try {
      const info = await telegramApi(cfg.token, 'getFile', { file_id: fileId });
      const resp = await fetch(`https://api.telegram.org/file/bot${cfg.token}/${info.file_path}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const texto = await resp.text();
      db = normalizarDb(JSON.parse(texto));
      registrarEvento('backup_restaurado', { detalhe: 'Backup do Telegram' });
      save();
      toast('Backup do Telegram restaurado.', 'success');
      navigateTo('dashboard');
    } catch (err) {
      toast('Falha ao restaurar do Telegram: ' + err.message + '. Se persistir, baixe o arquivo no chat e use "Restaurar backup".', 'danger');
    }
  }

  function atualizarStatusAuto() {
    const alvo = document.getElementById('autoStatusTexto');
    if (alvo) alvo.textContent = textoStatusAuto();
    // O dashboard não tem campos digitáveis: pode ser re-renderizado à vontade.
    if (paginaAtiva() === 'dashboard' && !document.querySelector('.modal.show')) {
      navigateTo('dashboard');
    }
  }

  function paginaAtiva() {
    const ativa = document.querySelector('.page-content.active');
    return ativa ? ativa.id.replace('page-', '') : '';
  }

  // Recarrega a tela em que o usuário está (em vez de pular pro dashboard),
  // fechando o modal para não ficar mostrando dado velho.
  function renderizarPaginaAtual() {
    closeModal();
    navigateTo(paginaAtiva() || 'dashboard');
  }

  function registrarPagamento(emprestimoId, parcelaNumero) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;

    const p = (e.parcelas || []).find(p => p.numero === parcelaNumero);
    if (!p) return;

    if (parcelaBaixada(p)) {
      toast('Esta parcela foi baixada: não é cobrada. Reabra no detalhe do empréstimo para cobrar de novo.', 'warning');
      return;
    }
    if (parcelaQuitada(p)) {
      toast('Esta parcela já está paga.', 'warning');
      return;
    }

    const devedor = getDevedor(e.devedor_id);
    const falta = faltaCentavos(p) / 100;
    const recebido = recebidoCentavos(p) / 100;

    const body = `
      <p><strong>Devedor:</strong> ${devedor ? esc(devedor.nome) : '—'}</p>
      <p><strong>Parcela:</strong> ${p.numero}ª de ${esc(e.descricao || '—')} — ${fmtBRL(p.amount)} — vence ${getVencimentoEmTexto(p)}</p>
      ${recebido > 0 ? `<p class="small text-warning mb-2">Já recebido: ${fmtBRL(recebido)}. Falta ${fmtBRL(falta)}.</p>` : ''}
      <div class="form-group">
        <label for="pagValor">Quanto chegou agora (R$) *</label>
        <input type="number" id="pagValor" class="form-control" step="0.01" min="0.01" max="${falta.toFixed(2)}" value="${falta.toFixed(2)}" required>
      </div>
      <div class="form-group">
        <label for="pagData">Quando o dinheiro chegou *</label>
        <input type="date" id="pagData" class="form-control" max="${todayStr()}" value="${todayStr()}" required>
      </div>
      <p class="text-muted small mb-0">
        Pode receber parte agora (ex: R$ 50 de R$ 200): a parcela fica como parcial e o que falta continua
        nas Cobranças. "Receber tudo" quita de uma vez. Se o dinheiro chegou em outro dia, mude a data
        para o recibo e o Histórico saírem certos.
      </p>
    `;

    // Aberto de dentro da cobrança (outro modal): espera o atual fechar antes.
    abrirDepoisDoModalAtual(() => showModal('Registrar pagamento', body, [
      { label: 'Receber tudo', class: 'btn-outline', onclick: `App.salvarPagamento(${emprestimoId}, ${parcelaNumero}, null)` },
      { label: 'Registrar', class: 'btn-success', onclick: `App.salvarPagamento(${emprestimoId}, ${parcelaNumero})` },
      { label: 'Cancelar', class: 'btn-outline', onclick: 'App.closeModal()' }
    ]));
  }

  // valorCentavos === null ("Receber tudo"): usa o que falta no momento do clique.
  function salvarPagamento(emprestimoId, parcelaNumero, valorCentavos) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;

    const p = (e.parcelas || []).find(p => p.numero === parcelaNumero);
    if (!p) return;

    const falta = faltaCentavos(p);
    if (!falta) {
      renderizarPaginaAtual();
      toast('Esta parcela já está paga.', 'warning');
      return;
    }

    let centavos;
    if (valorCentavos === null) {
      centavos = falta;
    } else if (typeof valorCentavos === 'number' && isFinite(valorCentavos)) {
      centavos = Math.round(valorCentavos);
    } else {
      const campo = document.getElementById('pagValor');
      const valor = campo ? parseFloat(String(campo.value).replace(',', '.')) : NaN;
      if (!valor || valor <= 0) {
        toast('Informe um valor maior que zero.', 'danger');
        return;
      }
      centavos = Math.round(valor * 100);
    }

    if (centavos <= 0) {
      toast('Informe um valor maior que zero.', 'danger');
      return;
    }
    if (centavos > falta) {
      toast(`O valor passa do que falta nesta parcela (${fmtBRL(falta / 100)}).`, 'danger');
      return;
    }

    // Data do recebimento: pode ter chegado antes de o app ser aberto. Ela
    // vira o ts do lançamento e alimenta o recibo, o `paid_date` da parcela e
    // o Histórico — antes tudo usava Date.now() e o comprovante saía com a
    // data do registro, não a do dinheiro.
    // Campo vazio é recusado de propósito (um `type=date` inválido fica vazio):
    // gravar com a data de hoje sem o dono ver seria pior que pedir de novo.
    const campoData = document.getElementById('pagData');
    const dataIso = campoData ? String(campoData.value || '') : todayStr();
    if (!dataIsoValida(dataIso)) {
      toast('Informe a data em que o dinheiro chegou.', 'danger');
      return;
    }
    if (dataIso > todayStr()) {
      toast('A data do recebimento não pode ser no futuro.', 'danger');
      return;
    }

    if (!Array.isArray(p.pagamentos)) p.pagamentos = [];
    p.pagamentos.push({ ts: tsDeDataIso(dataIso), centavos });
    sincronizarParcela(p);

    const quitou = parcelaQuitada(p);
    const devedor = getDevedor(e.devedor_id);
    registrarEvento(quitou ? 'pagamento' : 'pagamento_parcial', {
      devedor_id: e.devedor_id,
      emprestimo_id: e.id,
      detalhe: `${devedor ? devedor.nome : '—'} — ${p.numero}ª parcela — ${fmtBRL(centavos / 100)} de ${fmtBRL(p.amount)}`
        + (dataIso === todayStr() ? '' : ` — recebido em ${fmtDate(dataIso)}`)
        + (quitou ? '' : ` (faltam ${fmtBRL(faltaCentavos(p) / 100)})`)
    });

    // Assinatura: a próxima cobrança só entra quando a atual for quitada.
    const geradas = (quitou && e.origem === 'assinatura') ? gerarCobrancasAssinatura() : 0;

    save();
    renderizarPaginaAtual();
    // Fecha o modal: sem isso ele ficava aberto com o valor antigo no campo
    // (quem recebia 80 de 100 e ia lançar os outros 20 clicava em Registrar de
    // novo e via 80 pré-preenchido, que passava do que faltava). Ao fechar, o
    // próximo recebimento abre com a falta atualizada — e o recibo da quitação
    // consegue abrir em seguida, sem modal em cima de modal.
    closeModal();

    if (!quitou) {
      toast(`Pagamento parcial de ${fmtBRL(centavos / 100)} registrado. Faltam ${fmtBRL(faltaCentavos(p) / 100)}.`, 'success');
      return;
    }

    toast(geradas ? 'Pagamento registrado! A próxima cobrança da assinatura já foi lançada.' : 'Pagamento registrado!', 'success');
    abrirReciboDepoisDoModal(emprestimoId, parcelaNumero);
  }

  function desfazerPagamento(emprestimoId, parcelaNumero) {
    const e = getEmprestimo(emprestimoId);
    if (!e) return;

    const p = (e.parcelas || []).find(p => p.numero === parcelaNumero);
    if (!p) return;

    const recebido = recebidoCentavos(p);
    if (!recebido) {
      toast('Esta parcela não tem pagamento registrado.', 'warning');
      return;
    }

    const lista = Array.isArray(p.pagamentos) ? p.pagamentos : [];
    const ultimo = lista[lista.length - 1];
    const valor = ultimo ? Number(ultimo.centavos) || 0 : recebido;
    const tinhaDesconto = descontoCentavos(p) > 0;
    const aviso = lista.length > 1
      ? `Desfazer o último recebimento (${fmtBRL(valor / 100)}) da ${p.numero}ª parcela? Ela volta a ficar parcial.`
      : `Desfazer o pagamento de ${fmtBRL(valor / 100)} da ${p.numero}ª parcela?`;
    if (!confirm(tinhaDesconto ? `${aviso} O desconto do acordo nesta parcela também será desfeito.` : aviso)) return;

    if (lista.length) p.pagamentos.pop();
    // O desconto existe para fechar a parcela junto com o recebimento: desfazer
    // o pagamento devolve a cobrança cheia, senão a parcela ficaria "quitada"
    // por um acordo que na prática não aconteceu.
    if (tinhaDesconto) delete p.desconto;
    p.pago = false;
    p.paid_date = null;
    sincronizarParcela(p);

    const devedor = getDevedor(e.devedor_id);
    registrarEvento('pagamento_desfeito', {
      devedor_id: e.devedor_id,
      emprestimo_id: e.id,
      detalhe: `${devedor ? devedor.nome : '—'} — ${p.numero}ª parcela — ${fmtBRL(valor / 100)} desfeito`
        + (tinhaDesconto ? ' (desconto do acordo desfeito)' : '')
    });

    save();
    toast(tinhaDesconto ? 'Pagamento e desconto do acordo desfeitos.' : 'Pagamento desfeito.', 'warning');
    renderizarPaginaAtual();
  }

  // ============================================================
  // Histórico
  // ============================================================

  function eventosOrdenados() {
    const lista = Array.isArray(db.eventos) ? db.eventos.slice() : [];
    return lista.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  }

  function linhaEvento(ev) {
    const devedor = ev.devedor_id ? getDevedor(ev.devedor_id) : null;
    const neutro = ['pagamento_desfeito', 'devedor_excluido', 'emprestimo_excluido', 'assinatura_excluida'].includes(ev.tipo);
    const classe = neutro ? 'badge-atrasado' : (ev.tipo === 'pagamento' ? 'badge-pago' : 'badge-avencer');
    return `
      <tr>
        <td>${fmtDataHora(ev.ts)}</td>
        <td><span class="badge ${classe}">${esc(rotuloEvento(ev.tipo))}</span></td>
        <td>${devedor ? esc(devedor.nome) : '—'}</td>
        <td>${esc(ev.detalhe || '—')}</td>
      </tr>
    `;
  }

  function eventosFiltrados() {
    const campo = document.getElementById('filtroEvento');
    const tipo = (document.getElementById('filtroEventoTipo') || {}).value || '';
    const busca = (campo ? campo.value : '').toLowerCase().trim();
    return eventosOrdenados().filter(ev => {
      if (tipo && ev.tipo !== tipo) return false;
      if (!busca) return true;
      const devedor = ev.devedor_id ? getDevedor(ev.devedor_id) : null;
      return `${ev.detalhe || ''} ${devedor ? devedor.nome : ''} ${rotuloEvento(ev.tipo)}`.toLowerCase().includes(busca);
    });
  }

  function ultimosEventosHtml() {
    const lista = eventosOrdenados().slice(0, 5);
    if (!lista.length) {
      return `
        <div class="table-container mt-3">
          <h4 class="mb-2"><i class="bi bi-clock-history me-2"></i>Últimos eventos</h4>
          <p class="text-muted mb-0">Nada registrado ainda. Pagamentos, empréstimos e cobranças aparecem aqui conforme você usa o app.</p>
        </div>
      `;
    }
    return `
      <div class="table-container mt-3">
        <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
          <h4 class="mb-0"><i class="bi bi-clock-history me-2"></i>Últimos eventos</h4>
          <button class="btn btn-sm btn-outline" onclick="App.navigateTo('historico')">Ver histórico</button>
        </div>
        <table class="table">
          <thead>
            <tr><th>Quando</th><th>Evento</th><th>Devedor</th><th>Detalhe</th></tr>
          </thead>
          <tbody>${lista.map(linhaEvento).join('')}</tbody>
        </table>
      </div>
    `;
  }

  function renderHistorico() {
    const el = document.getElementById('page-historico');
    if (!el) return;

    // O render recria os campos: preserva texto, foco e cursor (igual à busca de devedores).
    const campoAntes = el.querySelector('#filtroEvento');
    const tinhaFoco = !!campoAntes && document.activeElement === campoAntes;
    const cursor = campoAntes ? campoAntes.selectionStart : null;
    const valorCampo = campoAntes ? campoAntes.value : '';
    const tipoAntes = (el.querySelector('#filtroEventoTipo') || {}).value || '';

    const tiposPresentes = Array.from(new Set(eventosOrdenados().map(ev => ev.tipo)));
    const lista = eventosFiltrados();

    el.innerHTML = `
      <h2 class="mb-3">Histórico</h2>
      <div class="table-container">
        <div class="row g-2 mb-3">
          <div class="col-md-6">
            <input type="text" id="filtroEvento" class="form-control" placeholder="Buscar por devedor ou detalhe..." value="${esc(valorCampo)}" oninput="App.renderHistorico()">
          </div>
          <div class="col-md-4">
            <select id="filtroEventoTipo" class="form-select" onchange="App.renderHistorico()">
              <option value="">Todos os eventos</option>
              ${tiposPresentes.map(t => `<option value="${esc(t)}"${t === tipoAntes ? ' selected' : ''}>${esc(rotuloEvento(t))}</option>`).join('')}
            </select>
          </div>
        </div>
        <table class="table">
          <thead>
            <tr><th>Quando</th><th>Evento</th><th>Devedor</th><th>Detalhe</th></tr>
          </thead>
          <tbody>
            ${lista.map(linhaEvento).join('') || '<tr><td colspan="4" class="text-center">Nenhum evento registrado.</td></tr>'}
          </tbody>
        </table>
        <button class="btn btn-outline mt-2" onclick="App.navigateTo('dashboard')">
          <i class="bi bi-arrow-left me-1"></i>Voltar ao dashboard
        </button>
      </div>
    `;

    const campoDepois = el.querySelector('#filtroEvento');
    if (campoDepois) {
      campoDepois.value = valorCampo;
      if (tinhaFoco) {
        campoDepois.focus();
        if (cursor !== null) campoDepois.setSelectionRange(cursor, cursor);
      }
    }
  }

  // Régua semanal: um resumo só, no Telegram, em vez de abrir cobrança por cobrança.
  async function enviarCobrancaAtrasados() {
    const atrasadas = [];
    db.emprestimos.forEach(e => {
      (e.parcelas || []).forEach(p => {
        if (!parcelaQuitada(p) && p.due_date && p.due_date < todayStr()) {
          atrasadas.push({
            emprestimo: e,
            numero: p.numero,
            falta: faltaCentavos(p) / 100,
            dias: diasDeAtraso(p.due_date),
            due_date: p.due_date
          });
        }
      });
    });

    if (!atrasadas.length) {
      toast('Nenhuma parcela atrasada para cobrar.', 'info');
      return;
    }

    atrasadas.sort((a, b) => a.due_date.localeCompare(b.due_date));
    const total = atrasadas.reduce((s, x) => s + x.falta, 0);
    const linhas = atrasadas.map(x => {
      const devedor = getDevedor(x.emprestimo.devedor_id);
      return `• ${devedor ? devedor.nome : '—'} — ${fmtBRL(x.falta).replace(/\u00a0/g, ' ')} — ${x.dias} dia(s) de atraso`;
    });
    const texto = `Cobranças atrasadas (${atrasadas.length})\n\n${linhas.join('\n')}\n\nTotal: ${fmtBRL(total).replace(/\u00a0/g, ' ')}`;

    try {
      await enviarTelegram(texto);
      toast('Resumo dos atrasados enviado pro seu Telegram.', 'success');
    } catch (err) {
      toast('Falha no Telegram: ' + err.message, 'danger');
    }
  }

  // ============================================================
  // Backup
  // ============================================================

  function renderBackup() {
    const el = document.getElementById('page-backup');
    if (!el) return;

    const tg = getTelegramConfig();
    const diasBackup = diasDesdeBackup();
    const snapshots = lerSnapshots();
    const arquivosAuto = lerEstadoAuto().arquivos || [];

    el.innerHTML = `
      <h2 class="mb-3">Backup <span class="small text-muted" style="font-size:.7em;">versão ${APP_VERSAO}</span></h2>
      <div class="table-container mb-3">
        <h4 class="mb-3"><i class="bi bi-list-ul me-2"></i>Histórico de eventos</h4>
        <p class="mb-3">O que aconteceu e quando: pagamentos (inclusive parciais), empréstimos, devedores e cobranças geradas. Fica neste navegador junto com os dados.</p>
        <button class="btn btn-outline" onclick="App.navigateTo('historico')">
          <i class="bi bi-clock-history me-1"></i>Ver histórico
        </button>
      </div>
      <div class="table-container mb-3">
        <h4 class="mb-3"><i class="bi bi-phone me-2"></i>App no celular</h4>
        <p class="mb-3">${textoInstalacao()}</p>
        <button class="btn btn-primary" onclick="App.instalarApp()">
          <i class="bi bi-download me-1"></i>Instalar app
        </button>
      </div>

      <div class="table-container">
        <p class="mb-3">Baixe este arquivo para salvar uma cópia dos seus dados. Para restaurar, use o botão "Restaurar backup".</p>
        <p class="small text-muted">Último backup: <strong>${textoBackup(diasBackup)}</strong>.</p>
        <div class="mb-3">
          <button class="btn btn-primary" onclick="App.downloadBackup()">
            <i class="bi bi-download me-1"></i>Baixar backup
          </button>
        </div>
        <div>
          <label class="btn btn-outline">
            <i class="bi bi-upload me-1"></i>Restaurar backup
            <input type="file" accept=".json" class="d-none" onchange="App.restoreBackup(event)">
          </label>
        </div>
      </div>

      <div class="table-container mt-3">
        <h4 class="mb-3"><i class="bi bi-clock-history me-2"></i>Versões anteriores (automáticas)</h4>
        <p class="mb-3">
          A cada alteração o app guarda aqui a versão anterior do banco, para desfazer uma edição ou
          exclusão por engano. Ficam as ${SNAPSHOT_MAX} mais recentes, neste navegador.
          Não substituem o backup em arquivo: se os dados do site forem apagados, elas vão junto.
        </p>
        ${snapshots.length ? `
          <table class="table">
            <thead>
              <tr>
                <th>Quando</th>
                <th>Devedores</th>
                <th>Empréstimos</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              ${snapshots.slice().reverse().map(s => {
                const resumo = resumirSnapshot(s);
                return `
                  <tr>
                    <td>${fmtDataHora(s.ts)}</td>
                    <td>${resumo.devedores}</td>
                    <td>${resumo.emprestimos}</td>
                    <td>
                      <button class="btn btn-sm btn-outline" onclick="App.restaurarSnapshot(${s.ts})" title="Restaurar esta versão">
                        <i class="bi bi-arrow-counterclockwise me-1"></i>Restaurar
                      </button>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        ` : '<p class="mb-0 text-muted">Nenhuma versão guardada ainda.</p>'}
      </div>

      <div class="table-container mt-3">
        <h4 class="mb-3"><i class="bi bi-trash3 me-2"></i>Lixeira</h4>
        <p class="mb-3">
          O que você excluir fica aqui por ${LIXEIRA_DIAS} dias, para restaurar se foi engano.
          Depois disso o item some de vez; para voltar mais atrás, use as versões anteriores, acima.
        </p>
        ${itensLixeira().length ? `
          <table class="table">
            <thead>
              <tr>
                <th>Tipo</th>
                <th>Item</th>
                <th>Excluído</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              ${itensLixeira().map(x => `
                <tr>
                  <td>${x.tipo === 'devedor' ? 'Devedor' : 'Empréstimo'}</td>
                  <td>${esc(descricaoLixeira(x))}</td>
                  <td>${fmtDataHora(x.ts)} <span class="small text-muted">(${diasRestantesLixeira(x)} dia(s))</span></td>
                  <td>
                    <button class="btn btn-sm btn-outline" onclick="App.restaurarLixeira(${x.id})" title="Restaurar este item">
                      <i class="bi bi-arrow-counterclockwise me-1"></i>Restaurar
                    </button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        ` : '<p class="mb-0 text-muted">Vazia — nada excluído nos últimos dias.</p>'}
      </div>

      <div class="table-container mt-3">
        <h4 class="mb-3"><i class="bi bi-telegram me-2"></i>Lembretes no Telegram</h4>          <p class="mb-3">
          O bot manda o lembrete de cobrança para <strong>você</strong>, e você repassa ao devedor.
          Crie um bot falando com o <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a>,
          envie <code>/start</code> para ele e clique em "Detectar chat ID".
          O token fica apenas neste navegador e não entra no backup.
        </p>
        <div class="form-group">
          <label for="tgToken">Token do bot</label>
          <input type="password" id="tgToken" class="form-control" placeholder="123456789:AA..." value="${tg.token || ''}">
        </div>
        <div class="form-group">
          <label for="tgChat">Seu chat ID</label>
          <input type="text" id="tgChat" class="form-control" placeholder="Detectado automaticamente" value="${tg.chatId || ''}">
        </div>
        <div class="d-flex gap-2 flex-wrap">
          <button class="btn btn-primary" onclick="App.salvarTelegram()">
            <i class="bi bi-check-lg me-1"></i>Salvar
          </button>
          <button class="btn btn-outline" onclick="App.detectarChatId()">
            <i class="bi bi-search me-1"></i>Detectar chat ID
          </button>
          <button class="btn btn-primary" onclick="App.enviarBackupAutoAgora()">
            <i class="bi bi-file-earmark-arrow-up me-1"></i>Enviar backup agora
          </button>
          <button class="btn btn-outline" onclick="App.enviarTesteTelegram()">
            <i class="bi bi-send me-1"></i>Enviar teste
          </button>
          <button class="btn btn-outline" onclick="App.diagnosticoTelegram()">
            <i class="bi bi-clipboard-pulse me-1"></i>Diagnóstico
          </button>
        </div>
        <pre id="tgDiag" class="d-none mt-3" style="white-space:pre-wrap; font-size:.85rem; line-height:1.5; background:rgba(255,255,255,.04); padding:.75rem; border-radius:.5rem; margin:0;"></pre>
      </div>

      <div class="table-container mt-3">
        <h4 class="mb-3"><i class="bi bi-shield-check me-2"></i>Backup automático no Telegram</h4>
        <p class="mb-2">
          Uma vez por dia, quando algo muda, o app manda o backup em arquivo (<code>.json</code>) para o seu chat
          com o bot — fora deste navegador. Se os dados do site forem apagados, os arquivos continuam no chat.
          O botão "Enviar backup agora" também está no card do Telegram, acima.
        </p>
        <p class="mb-3" id="autoStatusTexto">${textoStatusAuto()}</p>
        <div class="mb-3">
          <button class="btn btn-primary" onclick="App.enviarBackupAutoAgora()">
            <i class="bi bi-send me-1"></i>Enviar backup agora
          </button>
        </div>
        ${arquivosAuto.length ? `
          <table class="table">
            <thead>
              <tr>
                <th>Enviado</th>
                <th>Conteúdo</th>
                <th>Tamanho</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              ${arquivosAuto.map(a => `
                <tr>
                  <td>${fmtDataHora(a.ts)}</td>
                  <td>${a.devedores} devedor(es), ${a.emprestimos} empréstimo(s)</td>
                  <td>${Math.max(1, Math.round((a.tamanho || 0) / 1024))} KB</td>
                  <td>
                    <button class="btn btn-sm btn-outline" onclick="App.restaurarBackupTelegram('${a.file_id}')" title="Restaurar este backup">
                      <i class="bi bi-arrow-counterclockwise me-1"></i>Restaurar
                    </button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        ` : '<p class="mb-0 text-muted">Nenhum arquivo automático enviado ainda.</p>'}
        <p class="small text-muted mt-3 mb-0">
          Esta lista fica neste navegador. Se ele for apagado, baixe o arquivo do chat no Telegram e use
          "Restaurar backup" no card acima.
        </p>
      </div>
    `;
  }

  // O Chrome Android só permite instalar em HTTPS ou localhost; abrindo por IP
  // de rede (http://192.168...) não há instalação possível. Aqui explicamos o
  // caminho certo em vez de mostrar um botão que não faz nada.
  function textoInstalacao() {
    if (window.matchMedia('(display-mode: standalone)').matches) {
      return 'Você já está usando o app instalado, sem a barra do navegador.';
    }
    const local = ['localhost', '127.0.0.1'].includes(location.hostname);
    if (location.protocol !== 'https:' && !local) {
      return 'Instalar só funciona no endereço publicado (https), não por IP de rede. '
        + 'Abra a versão do GitHub Pages neste celular e use este botão.';
    }
    if (/iPhone|iPad|iPod/.test(navigator.userAgent)) {
      return 'No iPhone o Chrome/Safari não instalam por botão: toque em Compartilhar '
        + 'e depois em "Adicionar à Tela de Início".';
    }
    return 'Toque em "Instalar app" para adicionar o atalho na tela inicial e abrir sem a barra do navegador. '
      + 'Se o botão não abrir nada, use o menu ⋮ do Chrome → "Instalar app".';
  }

  function instalarApp() {
    const prompt = window.__instalarPrompt;
    if (!prompt) {
      toast(textoInstalacao(), 'warning');
      return;
    }
    prompt.prompt();
    prompt.userChoice.then((escolha) => {
      if (escolha.outcome === 'accepted') {
        window.__instalarPrompt = null;
        toast('App instalado. Abra pelo ícone na tela inicial.', 'success');
      } else {
        toast('Instalação cancelada.', 'warning');
      }
    });
  }

  // ------------------------------------------------------------
  // Calendário (.ics) dos vencimentos. O app não roda em segundo plano e não
  // manda push; quem avisa é o calendário do celular. Um evento de dia
  // inteiro por parcela em aberto, com lembrete no próprio dia.
  // ------------------------------------------------------------
  // Texto de campo iCalendar: barra invertida, ponto e vírgula, vírgula e
  // quebra de linha têm significado e precisam ser escapados (nome com
  // vírgula, tipo "Silva, Ana", quebraria o evento).
  function icsTexto(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\r?\n/g, '\\n');
  }

  // RFC 5545: linha de no máximo 75 octetos, continuação começando com um
  // espaço. A conta é em bytes (acento ocupa 2), não em caracteres.
  function icsDobrar(linha) {
    const enc = new TextEncoder();
    const partes = [];
    let atual = '';
    for (const ch of String(linha)) {
      if (atual && enc.encode(atual + ch).length > 73) {
        partes.push(atual);
        atual = ch;
      } else {
        atual += ch;
      }
    }
    if (atual) partes.push(atual);
    return partes.join('\r\n ');
  }

  function icsData(iso, maisDias) {
    const [y, m, d] = String(iso || todayStr()).split('-').map(Number);
    const dt = new Date(y, m - 1, d + (maisDias || 0));
    return `${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, '0')}${String(dt.getDate()).padStart(2, '0')}`;
  }

  function icsAgora() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  }

  // Sem id = todas as parcelas em aberto; com id = só as daquele empréstimo.
  function gerarICS(emprestimoId) {
    const alvo = (emprestimoId === undefined || emprestimoId === null) ? null : getEmprestimo(emprestimoId);
    const emprestimos = alvo ? [alvo] : db.emprestimos;
    const stamp = icsAgora();
    const linhas = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Controle de Emprestimos//PT-BR',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH'
    ];
    let eventos = 0;

    emprestimos.forEach(e => {
      const devedor = getDevedor(e.devedor_id);
      const nome = devedor ? devedor.nome : 'devedor';
      (e.parcelas || []).forEach(p => {
        const falta = faltaCentavos(p);
        if (!falta || !p.due_date) return;
        const valor = fmtBRL(falta / 100).replace(/\u00a0/g, ' ');
        const resumo = `Cobrar ${nome} — ${valor}`;
        const detalhe = [
          `Parcela ${p.numero}ª de ${e.descricao || 'empréstimo'} — ${valor}`,
          faltaCentavos(p) < Math.round((Number(p.amount) || 0) * 100)
            ? `Parcela de ${fmtBRL(p.amount).replace(/\u00a0/g, ' ')} com parte já recebida.`
            : '',
          'Lembrete criado pelo Controle de Empréstimos.'
        ].filter(Boolean).join('\n');

        linhas.push(
          'BEGIN:VEVENT',
          `UID:emprestimo-${e.id}-parcela-${p.numero}@controle-emprestimos`,
          `DTSTAMP:${stamp}`,
          `DTSTART;VALUE=DATE:${icsData(p.due_date)}`,
          `DTEND;VALUE=DATE:${icsData(p.due_date, 1)}`,
          `SUMMARY:${icsTexto(resumo)}`,
          `DESCRIPTION:${icsTexto(detalhe)}`,
          'TRANSP:TRANSPARENT',
          'BEGIN:VALARM',
          // Evento de dia inteiro começa à meia-noite: +9h avisa às 9h.
          'TRIGGER:PT9H',
          'ACTION:DISPLAY',
          `DESCRIPTION:${icsTexto(resumo)}`,
          'END:VALARM',
          'END:VEVENT'
        );
        eventos++;
      });
    });

    linhas.push('END:VCALENDAR');
    return { texto: linhas.map(icsDobrar).join('\r\n') + '\r\n', eventos };
  }

  function adicionarAoCalendario(emprestimoId) {
    const { texto, eventos } = gerarICS(emprestimoId);
    if (!eventos) {
      toast('Não há parcelas em aberto para adicionar ao calendário.', 'warning');
      return;
    }

    const [y, m, d] = todayStr().split('-');
    const blob = new Blob([texto], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `vencimentos_${d}${m}${y}.ics`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast(`${eventos} ${eventos === 1 ? 'vencimento' : 'vencimentos'} no arquivo. Abra para salvar no calendário.`, 'success');
  }

  function downloadBackup() {
    const data = JSON.stringify(db, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = nomeArquivoBackup(todayStr());
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    localStorage.setItem(BACKUP_KEY, String(Date.now()));
    toast('Backup baixado.', 'success');
    navigateTo('backup');
  }

  function restoreBackup(event) {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = e => {
      try {
        const data = JSON.parse(e.target.result);
        db = normalizarDb(data);
        registrarEvento('backup_restaurado', { detalhe: `Arquivo ${file.name || 'JSON'}` });
        save();
        toast('Backup restaurado!', 'success');
        navigateTo('dashboard');
      } catch (err) {
        toast('Erro ao restaurar: arquivo inválido.', 'danger');
      }
    };
    reader.readAsText(file);

    event.target.value = '';
  }

  // ============================================================
  // Aviso de versão nova
  // ============================================================

  // Chamado pelo index.html quando o service worker novo termina de instalar.
  // Sem isto o app continuaria rodando o código velho até um reload manual.
  function avisoAtualizacao() {
    if (document.getElementById('avisoAtualizacao')) return;

    const barra = document.createElement('div');
    barra.id = 'avisoAtualizacao';
    barra.className = 'aviso-atualizacao';
    barra.setAttribute('role', 'status');

    const texto = document.createElement('span');
    texto.textContent = 'Nova versão disponível.';

    const recarregar = document.createElement('button');
    recarregar.type = 'button';
    recarregar.className = 'btn btn-sm btn-light';
    recarregar.textContent = 'Recarregar';
    recarregar.onclick = recarregarApp;

    const fechar = document.createElement('button');
    fechar.type = 'button';
    fechar.className = 'btn-fechar';
    fechar.setAttribute('aria-label', 'Agora não');
    fechar.textContent = '×';
    fechar.onclick = () => barra.remove();

    barra.appendChild(texto);
    barra.appendChild(recarregar);
    barra.appendChild(fechar);
    document.body.appendChild(barra);
  }

  function recarregarApp() {
    window.location.reload();
  }

  // ============================================================
  // UI Helpers
  // ============================================================

  function showModal(title, bodyHtml, buttons = []) {
    const modalEl = document.getElementById('appModal');
    if (!modalEl) return;

    const titleEl = document.getElementById('appModalLabel');
    const bodyEl = document.getElementById('appModalBody');
    const footerEl = document.getElementById('appModalFooter');

    if (titleEl) titleEl.textContent = title;
    if (bodyEl) bodyEl.innerHTML = bodyHtml;

    const btnHtml = Array.isArray(buttons)
      ? buttons.map(b => `<button type="button" class="btn ${b.class || 'btn-secondary'}" onclick="${b.onclick}">${b.label}</button>`).join(' ')
      : (buttons || '<button type="button" class="btn btn-secondary" onclick="App.closeModal()">Fechar</button>');

    if (footerEl) footerEl.innerHTML = btnHtml;

    const closeBtn = modalEl.querySelector('.btn-close');
    if (closeBtn) closeBtn.onclick = () => closeModal();

    bootstrap.Modal.getOrCreateInstance(modalEl).show();
  }

  function closeModal() {
    const modalEl = document.getElementById('appModal');
    if (!modalEl) return;
    const instance = bootstrap.Modal.getInstance(modalEl);
    if (instance) instance.hide();
  }

  // acao = { label, onclick }: um botão dentro do aviso (ex.: "Desfazer" após
  // uma exclusão). Sem ação, o aviso é só texto, como sempre foi.
  function toast(msg, type = 'success', acao = null) {
    const toastEl = document.getElementById('appToast');
    if (!toastEl) return;

    const body = toastEl.querySelector('.toast-body');
    const icon = toastEl.querySelector('#toastIcon');

    // O mesmo toast é reaproveitado: limpa o botão da vez anterior.
    if (body) {
      body.textContent = msg;
      if (acao && acao.label && typeof acao.onclick === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-sm btn-outline ms-2';
        btn.textContent = acao.label;
        btn.onclick = () => {
          const inst = bootstrap.Toast.getInstance(toastEl);
          if (inst) inst.hide();
          acao.onclick();
        };
        body.appendChild(btn);
      }
    }
    if (icon) {
      icon.className = `bi bi-${type === 'success' ? 'check-circle-fill' : type === 'danger' ? 'exclamation-triangle-fill' : 'info-circle-fill'} me-2`;
    }

    // O autohide do Bootstrap fica desligado e o tempo é controlado aqui: o
    // mesmo toast é reaproveitado, e getOrCreateInstance ignora uma
    // configuração nova depois da primeira criação (o delay nunca mudaria).
    // Com "Desfazer" o aviso fica 10s: tempo do dedo chegar ao botão.
    const inst = bootstrap.Toast.getOrCreateInstance(toastEl, { autohide: false });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => inst.hide(), acao ? 10000 : 3000);
    inst.show();
  }

  function toastDesfazer(msg, entradaId) {
    toast(msg, 'success', { label: 'Desfazer', onclick: () => restaurarLixeira(entradaId) });
  }

  return {
    init,
    navigateTo,
    renderDevedores,
    renderEmprestimos,
    renderCobrancas,
    renderBackup,
    abrirDevedor,
    visualizarDevedor,
    editarDevedor,
    salvarDevedor,
    excluirDevedor,
    abrirNovoEmprestimo,
    abrirEmprestimo,
    abrirEditarEmprestimo,
    salvarEmprestimo,
    excluirEmprestimo,
    excluirCobrancaAssinatura,
    abrirAssinatura,
    atualizarPreviaFrequencia,
    salvarAssinatura,
    excluirAssinatura,
    gerarCobrancaAssinaturaAgora,
    abrirCobranca,
    abrirWhatsApp,
    abrirWhatsAppCobranca,
    getCobrancasAbertasDevedor,
    getDevedoresComCobranca,
    getCobrancaDevedorMensagem,
    abrirCobrancaDevedor,
    abrirWhatsAppCobrancaDevedor,
    previsaoRecebimento,
    getExtratoDevedor,
    getExtratoMensagem,
    abrirExtratoDevedor,
    abrirWhatsAppExtrato,
    normalizarTelefone,
    abrirEmail,
    abrirEmailCobranca,
    abrirRecibo,
    abrirWhatsAppRecibo,
    getReciboMensagem,
    gerarICS,
    adicionarAoCalendario,
    abrirMensagens,
    editarMensagens,
    salvarMensagens,
    restaurarMensagensPadrao,
    copiarTexto,
    desfazerPagamento,
    salvarPagamento,
    baixarParcela,
    baixarParcelasEmAberto,
    confirmarBaixaRestantes,
    reabrirParcela,
    abrirAcordo,
    confirmarAcordo,
    atualizarPreviaAcordo,
    totalEmAberto,
    descontoCentavos,
    perdoadoCentavos,
    voltarAoEmprestimo,
    itensLixeira,
    restaurarLixeira,
    enviarCobrancaAtrasados,
    renderHistorico,
    salvarTelegram,
    detectarChatId,
    enviarTesteTelegram,
    diagnosticoTelegram,
    enviarCobrancaTelegram,
    enviarBackupAutoAgora,
    restaurarBackupTelegram,
    registrarPagamento,
    instalarApp,
    avisoAtualizacao,
    recarregarApp,
    restaurarSnapshot,
    downloadBackup,
    restoreBackup,
    showModal,
    closeModal,
    toast,

    // ------------------------------------------------------------
    // Gancho da suíte de regressão (`testes.html`): expõe os pedaços puros
    // (cálculo de parcela, datas, backup, .ics) sem passar pela tela. O app
    // normal não usa nada daqui; `definirBanco` troca o banco em memória para
    // os testes montarem o cenário que quiserem.
    // ------------------------------------------------------------
    _testes: {
      definirBanco(dados) {
        db = normalizarDb(JSON.parse(JSON.stringify(dados || {})));
        return db;
      },
      banco() { return db; },
      versao: APP_VERSAO,
      normalizarDb,
      faltaCentavos, recebidoCentavos, baixaCentavos, descontoCentavos, perdoadoCentavos,
      parcelaQuitada, parcelaBaixada, sincronizarParcela, totalEmAberto,
      recebidoNoMes, getDevedorBalance, getCobrancasAbertasDevedor,
      esc, fmtBRL, fmtDate, monthLabel, addMonthsToDate, somaDias, nomeArquivoBackup,
      todayStr, monthStr, dataIsoValida, tsDeDataIso, isoDeTs, getVencimentoEmTexto,
      normalizarFrequencia, vencimentoAssinatura, periodosParaGerar, proximoPeriodoAssinatura,
      gerarICS, icsTexto, aplicarModelo, getModelos
    }
  };
})();

// Exportar para o escopo global para que os onclick do HTML funcionem
  if (typeof window !== 'undefined') {
    window.App = App;

    // `testes.html` abre a página com __SEM_INIT: sem tela para montar e sem
    // gerar cobrança de assinatura — a suíte chama as funções direto.
    if (!window.__SEM_INIT) {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => App.init());
      } else {
        App.init();
      }
    }
  }
