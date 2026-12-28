/* ========================================================
   PCF - Personal Financial Control
   store.js — Camada de persistência: Firebase Firestore + Firebase Auth
   ======================================================== */
window.PCF = window.PCF || {};

PCF.Store = (() => {
  /* ---------- Referências Firebase ---------- */
  const _auth = () => PCF.Firebase.auth;
  const _db   = () => PCF.Firebase.db;

  /* ---------- Cache em memória (mantém API síncrona das páginas) ---------- */
  const _cache = {};

  /* ---------- Colunas de dados por usuário ---------- */
  const DATA_COLS = [
    'transacoes', 'categorias', 'emocoes', 'emocoes_config', 'imc', 'agenda', 'agenda_config',
    'habitos', 'reg_habitos', 'frases', 'contatos', 'diario', 'diario_tabs',
    'rodavida_reg', 'rodavida_config', 'plano_acao', 'saude_eventos', 'saude_medicamentos',
    'saude_doses', 'saude_ficha', 'saude_sinais', 'saude_sintomas', 'saude_sono', 'saude_vacinas',
    'virtudes_config', 'virtudes_reg', 'linha_tempo', 'uso_funcionalidades', 'atividades',
    'jogo_palavras', 'jogo_palavras_estado', 'jogos_historico', 'financeiro_filtros'
  ];

  /* ---------- Resolve chave de cache → {col, uid} ---------- */
  // Prefixos mais longos primeiro: evita que 'jogo_palavras_estado' caia em 'jogo_palavras',
  // 'emocoes_config' em 'emocoes' e 'diario_tabs' em 'diario'.
  const DATA_COLS_BY_PREFIX = [...DATA_COLS].sort((a, b) => b.length - a.length);
  const _parseKey = (key) => {
    for (const col of DATA_COLS_BY_PREFIX) {
      const prefix = `pcf_${col}_`;
      if (key.startsWith(prefix)) {
        const uid = key.slice(prefix.length);
        if (uid) return { col, uid };
      }
    }
    return null;
  };

  /* ---------- Primitivos: cache síncrono + Firestore assíncrono ---------- */
  const _get = (key) => {
    const v = _cache[key];
    return v !== undefined ? v : null;
  };

  // Altera o cache na hora e envia ao Firestore pelo PCF.Sync, que junta com o que outros aparelhos gravaram.
  // semente: dado padrão, gravado só se o usuário ainda não tiver nada no servidor.
  const _set = (key, val, { semente = false } = {}) => {
    _cache[key] = val;
    if (_parseKey(key) && _auth().currentUser) PCF.Sync.gravar(key, { semente });
  };

  const _copiar = (v) => JSON.parse(JSON.stringify(v));
  const { _uid, CAT_PAGAMENTO_FATURA, HABITOS_DEFAULT, RODA_VIDA_CONFIG_DEFAULT, DIARIO_TABS_DEFAULT } = PCF.StoreDefaults;
  const HABITOS_DEFAULT_DOC = 'habitos_defaults';
  const EMOCOES_DEFAULT_DOC = 'emocoes_defaults';
  const EMOCOES_SYNC_VERSION = 2;

  /* ---------- USERS ---------- */
  const getUsers = () => _cache['pcf_users'] || [];
  const getUserById = (id) => getUsers().find(u => u.id === id);

  let _publicaPadroes = false;

  /* ---- loadAll: popula cache com dados do Firestore após login ---- */
  const loadAll = async (uid) => {
    let profileSnap = await _db().collection('users').doc(uid).get();
    // Retry único: novo usuário (Google ou e-mail) pode ter race condition entre
    // a criação do perfil e o disparo do onAuthStateChanged
    if (!profileSnap.exists) {
      await new Promise(r => setTimeout(r, 1400));
      profileSnap = await _db().collection('users').doc(uid).get();
    }
    const profile = profileSnap.exists ? profileSnap.data() : {};
    // Padrões publicados pelo administrador: sem conexão e sem cópia no aparelho, segue sem eles
    const padroes = await Promise.all([HABITOS_DEFAULT_DOC, EMOCOES_DEFAULT_DOC].map(doc =>
      _db().collection('meta').doc(doc).get()
        .then(s => (s.exists ? s.data() : null))
        .catch(err => { if (err.code === 'unavailable') return null; throw err; })));
    _cache['pcf_habitos_defaults'] = padroes[0]?.value || null;
    _cache['pcf_emocoes_defaults'] = padroes[1]?.value || null;
    // Quem publica os padrões é reconhecido pelo uid. Documentos antigos só têm o nome:
    // valem até a próxima publicação, que grava o uid.
    const responsavel = padroes.find(d => d?.responsavelUid)?.responsavelUid;
    _publicaPadroes = !!profile.isAdmin && (responsavel
      ? responsavel === uid
      : padroes.some(d => d?.administrador && d.administrador === (profile.nome || '').trim()));
    if (profile.isAdmin) {
      const snap = await _db().collection('users').get();
      const users = [];
      snap.forEach(d => users.push({ id: d.id, ...d.data() }));
      _cache['pcf_users'] = users;
    } else {
      _cache['pcf_users'] = [{ id: uid, ...profile }];
    }
    const { offline } = await PCF.Sync.carregar(uid);
    // Sem conexão, os dados vêm da cópia do aparelho: nada de criar padrões nem publicar.
    if (offline) return;
    _seedDefaults(uid);
    // Publica também hábitos que já estavam cadastrados antes desta versão.
    if (_publicaPadroes) _publishHabitosDefault(getHabitos());
    if (_publicaPadroes) {
      const catalogoCodigo = _cache['pcf_emocoes_catalogo_codigo'];
      const configPadrao = Array.isArray(catalogoCodigo)
        ? _criarEmocoesDoModelo(catalogoCodigo)
        : getEmocoesConfig();
      const migrou = await _syncEmocoesDefaultForAllUsers(configPadrao);
      _publishEmocoesDefault(migrou ? configPadrao : getEmocoesConfig());
    }
  };

  /* ---- loginWithGoogle: entrar ou cadastrar via conta Google ---- */
  const loginWithGoogle = async () => {
    try {
      const provider = new firebase.auth.GoogleAuthProvider();
      const result = await _auth().signInWithPopup(provider);
      // Cria perfil no Firestore apenas se for o primeiro acesso do usuário
      if (result.additionalUserInfo.isNewUser) {
        const bootstrapSnap = await _db().collection('meta').doc('bootstrap').get();
        const isFirst = !bootstrapSnap.exists;
        const fbUser = result.user;
        const profile = {
          nome: fbUser.displayName || '',
          email: fbUser.email || '',
          cpf: '', telefone: '', dataNascimento: '',
          login: fbUser.email || '',
          isAdmin: isFirst,
          dataCadastro: _hojeISO(),
        };
        await _db().collection('users').doc(fbUser.uid).set(profile);
        await registrarAtividade(fbUser.uid, 'conta_criada');
        if (isFirst) {
          await _db().collection('meta').doc('bootstrap')
            .set({ createdAt: new Date().toISOString() }).catch(() => {});
        }
      }
      await registrarAtividade(result.user.uid, 'login');
      return { ok: true };
    } catch (err) {
      if (['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(err.code))
        return { ok: false, msg: '' }; // usuário fechou o popup — sem mensagem de erro
      return { ok: false, msg: err.message };
    }
  };

  /* ---- registerSelf: auto-cadastro via Firebase Auth ---- */
  const registerSelf = async (data, password) => {
    try {
      // Verifica se já existe algum usuário via doc público — sem exigir permissão de admin
      // (substituiu list() que bloqueava antes do documento do usuário existir)
      const bootstrapSnap = await _db().collection('meta').doc('bootstrap').get();
      const isFirst = !bootstrapSnap.exists;

      const cred = await _auth().createUserWithEmailAndPassword(data.email, password);
      const profile = {
        nome: data.nome || '', cpf: data.cpf || '', email: data.email,
        telefone: data.telefone || '', dataNascimento: data.dataNascimento || '',
        login: data.login || data.email,
        isAdmin: isFirst,
        dataCadastro: _hojeISO(),
      };
      // O create é permitido pela regra request.auth.uid == userId (usuário recém autenticado)
      await _db().collection('users').doc(cred.user.uid).set(profile);
      await registrarAtividade(cred.user.uid, 'conta_criada');
      // Marca que já existe pelo menos um usuário
      if (isFirst) {
        await _db().collection('meta').doc('bootstrap').set({ createdAt: new Date().toISOString() }).catch(() => {});
      }
      return { ok: true };
    } catch (err) {
      if (err.code === 'auth/email-already-in-use') return { ok: false, msg: 'E-mail já cadastrado' };
      if (err.code === 'auth/weak-password')        return { ok: false, msg: 'Senha fraca (mín. 6 caracteres)' };
      return { ok: false, msg: err.message };
    }
  };

  /* ---- createUser: admin cria usuário via app Firebase secundário ---- */
  const createUser = async (data, password) => {
    if (!data.email) return { ok: false, msg: 'E-mail é obrigatório' };
    if (!password)   return { ok: false, msg: 'Senha é obrigatória' };
    const users = getUsers();
    if (data.login && users.some(u => u.login === data.login)) return { ok: false, msg: 'Login já existe' };
    if (data.cpf   && users.some(u => u.cpf   === data.cpf))   return { ok: false, msg: 'CPF já cadastrado' };
    try {
      const secApp  = firebase.initializeApp(PCF.Firebase.config, 'pcf_sec_' + Date.now());
      const secAuth = firebase.auth(secApp);
      let cred;
      try   { cred = await secAuth.createUserWithEmailAndPassword(data.email, password); }
      finally { await secAuth.signOut().catch(() => {}); await secApp.delete().catch(() => {}); }
      const profile = {
        nome: data.nome || '', cpf: data.cpf || '', email: data.email,
        telefone: data.telefone || '', dataNascimento: data.dataNascimento || '',
        login: data.login || data.email,
        isAdmin: !!data.isAdmin,
        dataCadastro: _hojeISO(),
      };
      await _db().collection('users').doc(cred.user.uid).set(profile);
      await registrarAtividade(cred.user.uid, 'conta_criada');
      DATA_COLS.forEach(col => { _cache[`pcf_${col}_${cred.user.uid}`] = null; });
      _seedDefaults(cred.user.uid);
      const user = { id: cred.user.uid, ...profile };
      _cache['pcf_users'] = [...getUsers(), user];
      return { ok: true, user };
    } catch (err) {
      if (err.code === 'auth/email-already-in-use') return { ok: false, msg: 'E-mail já cadastrado' };
      if (err.code === 'auth/weak-password')        return { ok: false, msg: 'Senha fraca (mín. 6 caracteres)' };
      return { ok: false, msg: err.message };
    }
  };

  /* ---- alterarSenha: só a do próprio usuário; o Firebase não permite trocar a de outra pessoa ---- */
  const temSenha = () => !!_auth().currentUser?.providerData.some(p => p.providerId === 'password');
  const alterarSenha = async (atual, nova) => {
    const user = _auth().currentUser;
    if (!user) return { ok: false, msg: 'Sessão encerrada. Entre novamente.' };
    if (temSenha() && !atual) return { ok: false, msg: 'Informe a senha atual para definir uma nova.' };
    try {
      if (temSenha()) {
        await user.reauthenticateWithCredential(firebase.auth.EmailAuthProvider.credential(user.email, atual));
      }
      await user.updatePassword(nova);
      return { ok: true };
    } catch (err) {
      const msgs = {
        'auth/wrong-password': 'Senha atual incorreta.',
        'auth/invalid-credential': 'Senha atual incorreta.',
        'auth/invalid-login-credentials': 'Senha atual incorreta.',
        'auth/weak-password': 'Senha fraca (mín. 6 caracteres).',
        'auth/too-many-requests': 'Muitas tentativas. Aguarde alguns minutos e tente de novo.',
        'auth/network-request-failed': 'Sem conexão. A senha não foi alterada.',
        'auth/requires-recent-login': 'Por segurança, saia, entre novamente e repita a troca de senha.',
      };
      return { ok: false, msg: msgs[err.code] || `A senha não foi alterada: ${err.message}` };
    }
  };

  const updateUser = async (id, data) => {
    if (navigator.onLine === false) return { ok: false, msg: 'Sem conexão. Os dados do usuário não foram alterados.' };
    const users = getUsers();
    const idx = users.findIndex(u => u.id === id);
    if (idx === -1) return { ok: false, msg: 'Usuário não encontrado' };
    if (data.login && data.login !== users[idx].login && users.some(u => u.login === data.login))
      return { ok: false, msg: 'Login já existe' };
    const { senhaHash, ...profileData } = data;
    // Apenas admin pode alterar o campo isAdmin (defesa em código + regras Firestore)
    if (!currentUserIsAdmin()) delete profileData.isAdmin;
    await _db().collection('users').doc(id).update(profileData);
    users[idx] = { ...users[idx], ...profileData };
    _cache['pcf_users'] = users;
    await registrarAtividade(id, 'perfil_atualizado');
    return { ok: true };
  };

  const deleteUser = async (id) => {
    await _db().collection('users').doc(id).delete();
    await Promise.all(DATA_COLS.map(col =>
      _db().collection('users').doc(id).collection('data').doc(col).delete().catch(() => {})
    ));
    _cache['pcf_users'] = getUsers().filter(u => u.id !== id);
    DATA_COLS.forEach(col => { delete _cache[`pcf_${col}_${id}`]; });
  };

  /* ---------- SESSÃO (gerenciada pelo Firebase Auth) ---------- */
  const getSession = () => {
    const u = _auth().currentUser;
    if (!u) return null;
    const profile = getUserById(u.uid) || {};
    return { userId: u.uid, login: profile.login || u.email };
  };
  let _saindo = false;
  const saindo = () => _saindo;
  // Sai da conta e apaga a cópia dos dados deste aparelho. A página recarrega porque
  // o Firestore não volta a funcionar depois de encerrado.
  const clearSession = async () => {
    _saindo = true;
    const uid = currentUserId();
    const limite = (promessa) => Promise.race([promessa.catch(() => {}), new Promise(r => setTimeout(r, 1500))]);
    if (uid) await limite(registrarAtividade(uid, 'logout'));
    limparMemoria();
    try {
      await _auth().signOut();
    } catch (err) {
      console.warn('[PCF] Falha ao sair:', err.message);
    }
    await limite(_db().terminate().then(() => _db().clearPersistence()));
    window.location.reload();
  };
  const limparMemoria = () => {
    PCF.Sync.encerrar();
    Object.keys(_cache).forEach(k => delete _cache[k]);
  };
  const currentUserId = () => _auth().currentUser?.uid || null;
  const currentUserIsAdmin = () => {
    const uid = currentUserId();
    if (!uid) return false;
    return !!(getUserById(uid)?.isAdmin);
  };

  const getAtividadesUsuario = async (userId) => {
    if (!userId || (!currentUserIsAdmin() && userId !== currentUserId())) return [];
    const key = `pcf_atividades_${userId}`;
    let atividades = _cache[key];
    if (!Array.isArray(atividades)) {
      const snap = await _db().collection('users').doc(userId).collection('data').doc('atividades').get();
      atividades = snap.exists ? (snap.data().value || []) : [];
      _cache[key] = atividades;
    }
    return [...atividades].sort((a, b) => (b.data || '').localeCompare(a.data || ''));
  };

  const registrarAtividade = async (userId, tipo, detalhes = {}) => {
    if (!userId) return;
    const key = `pcf_atividades_${userId}`;
    let atividades = _cache[key];
    if (!Array.isArray(atividades)) {
      try {
        const snap = await _db().collection('users').doc(userId).collection('data').doc('atividades').get();
        atividades = snap.exists ? (snap.data().value || []) : [];
      } catch {
        atividades = [];
      }
    }
    const nova = [{ id: _uid(), tipo, data: new Date().toISOString(), ...detalhes }, ...atividades].slice(0, 200);
    _cache[key] = nova;
    await _db().collection('users').doc(userId).collection('data').doc('atividades')
      .set({ value: nova })
      .catch(err => console.warn('[PCF] Firestore atividade:', err.message));
  };

  /* ---------- USO DE FUNCIONALIDADES ---------- */
  const _usoU = () => `pcf_uso_funcionalidades_${currentUserId()}`;
  const getUsoFuncionalidades = () => _get(_usoU()) || [];
  const saveUsoFuncionalidades = (u) => _set(_usoU(), u || []);
  const registrarUsoFuncionalidade = (data) => {
    const hash = data?.hash || '';
    if (!hash || hash === '#politica-privacidade') return;
    const all = getUsoFuncionalidades();
    all.push({
      id: _uid(),
      hash,
      label: data.label || hash.replace('#', ''),
      grupo: data.grupo || 'Geral',
      data: new Date().toISOString(),
    });
    saveUsoFuncionalidades(all.slice(-1000));
  };
  const getRelatorioUsoFuncionalidades = async () => {
    if (!currentUserIsAdmin()) return [];
    const users = getUsers();
    const rows = await Promise.all(users.map(async (user) => {
      const key = `pcf_uso_funcionalidades_${user.id}`;
      let usos = _cache[key];
      if (!Array.isArray(usos)) {
        const snap = await _db().collection('users').doc(user.id).collection('data').doc('uso_funcionalidades').get();
        usos = snap.exists ? (snap.data().value || []) : [];
        _cache[key] = usos;
      }
      return { user, usos };
    }));
    return rows;
  };

  /* ---------- LINHA DO TEMPO ---------- */
  const _ltkU = () => `pcf_linha_tempo_${currentUserId()}`;
  const getLinhaTempo = () => _get(_ltkU()) || [];
  const saveLinhaTempo = (eventos) => _set(_ltkU(), eventos);
  const addEventoLinhaTempo = (evento) => {
    const all = getLinhaTempo();
    all.push({ id: _uid(), criadoEm: new Date().toISOString(), ...evento });
    saveLinhaTempo(all);
    return all;
  };
  const updateEventoLinhaTempo = (id, data) => {
    const all = getLinhaTempo();
    const i = all.findIndex(e => e.id === id);
    if (i >= 0) {
      all[i] = { ...all[i], ...data, atualizadoEm: new Date().toISOString() };
      saveLinhaTempo(all);
    }
    return all;
  };
  const deleteEventoLinhaTempo = (id) => {
    const all = getLinhaTempo().filter(e => e.id !== id);
    saveLinhaTempo(all);
    return all;
  };

  /* ---------- TRANSAÇÕES ---------- */
  const _tkU = () => `pcf_transacoes_${currentUserId()}`;
  const _normalizarCategoriaFinanceira = (categoria) => categoria === 'Sonhos' ? 'Propósitos' : categoria;
  // "Cartão Crédito" foi dividido em Compra e Pagamento (da fatura).
  const PGTO_CARTAO_COMPRA = 'Cartão de Crédito (Compra)';
  const _normalizarFormaPagamento = (t) => {
    if (t?.categoria === CAT_PAGAMENTO_FATURA) return 'Cartão de Crédito (Pagamento)';
    if (['Cartão Crédito', 'Cartão Crédito Compra'].includes(t?.formaPagamento)) return PGTO_CARTAO_COMPRA;
    return t?.formaPagamento;
  };
  const _normalizarTransacaoFinanceira = (t) => {
    const n = { ...t, categoria: _normalizarCategoriaFinanceira(t?.categoria) };
    const formaPagamento = _normalizarFormaPagamento(n);
    if (formaPagamento !== undefined) n.formaPagamento = formaPagamento;
    if (n.categoria === CAT_PAGAMENTO_FATURA) n.subcategoria = '';
    return n;
  };
  const getTransacoes = () => {
    const raw = _get(_tkU()) || [];
    const normalizadas = raw.map(_normalizarTransacaoFinanceira);
    if (JSON.stringify(raw) !== JSON.stringify(normalizadas)) _set(_tkU(), normalizadas);
    return normalizadas;
  };
  const saveTransacoes = (t) => _set(_tkU(), (t || []).map(_normalizarTransacaoFinanceira));
  const addTransacao = (t) => { const all = getTransacoes(); all.push({ id: _uid(), ..._normalizarTransacaoFinanceira(t) }); saveTransacoes(all); return all; };
  const updateTransacao = (id, data) => { const all = getTransacoes(); const i = all.findIndex(t => t.id === id); if (i >= 0) { all[i] = { ...all[i], ...data }; saveTransacoes(all); } return all; };
  const deleteTransacao = (id) => { const all = getTransacoes().filter(t => t.id !== id); saveTransacoes(all); return all; };
  const addTransacoesLote = (lista) => { const all = getTransacoes(); (lista || []).forEach(t => all.push({ id: _uid(), ..._normalizarTransacaoFinanceira(t) })); saveTransacoes(all); return all; };

  /* ---------- FILTROS FINANCEIROS (compartilhados por Painel, Base e Relatório) ---------- */
  const _ffU = () => `pcf_financeiro_filtros_${currentUserId()}`;
  const FILTROS_FINANCEIRO_PADRAO = { tipo: '', mes: '', ano: '', cat: '', receitas: true, despesas: true, investimentos: true };
  const getFiltrosFinanceiro = () => ({ ...FILTROS_FINANCEIRO_PADRAO, ...(_get(_ffU()) || {}) });
  const saveFiltrosFinanceiro = (parcial) => { const f = { ...getFiltrosFinanceiro(), ...parcial }; _set(_ffU(), f); return f; };

  /* ---------- CATEGORIAS ---------- */
  const _ckU = () => `pcf_categorias_${currentUserId()}`;
  const _normalizarCategoriaConfig = (c) => {
    const normalizada = { ...c, categoria: _normalizarCategoriaFinanceira(c?.categoria) };
    if (normalizada.tipoOperacao === 'INVESTIMENTO' && normalizada.categoria === 'Investimentos') {
      const subcategorias = normalizada.subcategorias || [];
      const temAcoes = subcategorias.some(s => (typeof s === 'string' ? s : s?.nome) === 'Ações');
      const comAcoes = temAcoes ? subcategorias : [...subcategorias, { nome: 'Ações', tipo: 'Variável' }];
      const ordemFinal = ['Ações', 'Poupança', 'Outros'];
      normalizada.subcategorias = [...comAcoes].sort((a, b) => {
        const nomeA = typeof a === 'string' ? a : a?.nome;
        const nomeB = typeof b === 'string' ? b : b?.nome;
        const idxA = ordemFinal.indexOf(nomeA);
        const idxB = ordemFinal.indexOf(nomeB);
        if (idxA >= 0 && idxB >= 0) return idxA - idxB;
        if (idxA >= 0) return 1;
        if (idxB >= 0) return -1;
        return 0;
      });
    }
    return normalizada;
  };
  // Categoria de sistema (sem subcategorias), sempre a última da lista.
  const _garantirCategoriaFatura = (cats) => {
    if (!cats.length) return cats;
    const ehFatura = c => c.tipoOperacao === 'DESPESA' && c.categoria === CAT_PAGAMENTO_FATURA;
    const existente = cats.find(ehFatura);
    return [
      ...cats.filter(c => !ehFatura(c)),
      { ...(existente || { id: _uid() }), tipoOperacao: 'DESPESA', categoria: CAT_PAGAMENTO_FATURA, subcategorias: [], sistema: true },
    ];
  };
  const getCategorias = () => {
    const raw = _get(_ckU()) || [];
    const normalizadas = _garantirCategoriaFatura(raw.map(_normalizarCategoriaConfig));
    if (JSON.stringify(raw) !== JSON.stringify(normalizadas)) _set(_ckU(), normalizadas);
    return normalizadas;
  };
  const saveCategorias = (c) => _set(_ckU(), _garantirCategoriaFatura((c || []).map(_normalizarCategoriaConfig)));
  const addCategoria = (c) => { const all = getCategorias(); all.push({ id: _uid(), ...c }); saveCategorias(all); return all; };
  const updateCategoria = (id, data) => { const all = getCategorias(); const i = all.findIndex(c => c.id === id); if (i >= 0) { all[i] = { ...all[i], ...data }; saveCategorias(all); } return all; };
  const deleteCategoria = (id) => { const all = getCategorias().filter(c => c.id !== id); saveCategorias(all); return all; };

  /* ---------- EMOÇÕES REGISTRO ---------- */
  const _ekU = () => `pcf_emocoes_${currentUserId()}`;
  const _mergeEmocaoTexto = (situacao, descricao, situacaoDescricao) => {
    if (situacaoDescricao && situacaoDescricao.trim()) return situacaoDescricao.trim();
    const partes = [situacao, descricao].map(v => (v || '').trim()).filter(Boolean);
    return partes.filter((v, i) => partes.indexOf(v) === i).join('\n\n');
  };
  const _normalizeEmocao = (e) => {
    const situacaoDescricao = _mergeEmocaoTexto(e?.situacao, e?.descricao, e?.situacaoDescricao);
    const normalizada = { ...e, situacaoDescricao };
    delete normalizada.situacao;
    delete normalizada.descricao;
    return normalizada;
  };
  const getEmocoes = () => {
    const raw = _get(_ekU()) || [];
    const normalizadas = raw.map(_normalizeEmocao);
    if (JSON.stringify(raw) !== JSON.stringify(normalizadas)) _set(_ekU(), normalizadas);
    return normalizadas;
  };
  const saveEmocoes = (e) => _set(_ekU(), (e || []).map(_normalizeEmocao));
  const addEmocao = (e) => { const all = getEmocoes(); all.push({ id: _uid(), ..._normalizeEmocao(e) }); saveEmocoes(all); return all; };
  const updateEmocao = (id, data) => { const all = getEmocoes(); const i = all.findIndex(e => e.id === id); if (i >= 0) { all[i] = { ...all[i], ..._normalizeEmocao(data) }; saveEmocoes(all); } return all; };
  const deleteEmocao = (id) => { const all = getEmocoes().filter(e => e.id !== id); saveEmocoes(all); return all; };

  /* ---------- EMOÇÕES CONFIG ---------- */
  const _ecU = () => `pcf_emocoes_config_${currentUserId()}`;
  const getEmocoesConfig = () => _get(_ecU()) || [];
  const _modeloEmocoesSemIds = (config) => (config || []).map(({ id, ...superior }) => ({
    ...superior,
    medias: (superior.medias || []).map(({ id: medId, ...media }) => ({
      ...media,
      inferiores: (media.inferiores || []).map(({ id: infId, ...inferior }) => ({ ...inferior })),
    })),
  }));
  const _criarEmocoesDoModelo = (modelo) => (modelo || []).map(superior => ({
    ...superior,
    id: _uid(),
    medias: (superior.medias || []).map(media => ({
      ...media,
      id: _uid(),
      inferiores: (media.inferiores || []).map(inferior => ({ ...inferior, id: _uid() })),
    })),
  }));
  const _publishEmocoesDefault = (config) => {
    if (!_publicaPadroes) return;
    const modelo = _modeloEmocoesSemIds(config);
    _cache['pcf_emocoes_defaults'] = modelo;
    _db().collection('meta').doc(EMOCOES_DEFAULT_DOC).set({
      value: modelo,
      administrador: (getUserById(currentUserId())?.nome || '').trim(),
      responsavelUid: currentUserId(),
      atualizadoEm: new Date().toISOString(),
    }).catch(err => console.warn('[PCF] Firestore emoções padrão:', err.message));
  };
  const _syncEmocoesDefaultForAllUsers = async (config) => {
    if (!_publicaPadroes) return;
    const adminId = currentUserId();
    const markerRef = _db().collection('users').doc(adminId)
      .collection('data').doc(`emocoes_sync_global_v${EMOCOES_SYNC_VERSION}`);
    const marker = await markerRef.get();
    if (marker.exists) return false;

    const users = getUsers();
    const tamanhoLote = 400;
    for (let inicio = 0; inicio < users.length; inicio += tamanhoLote) {
      const batch = _db().batch();
      users.slice(inicio, inicio + tamanhoLote).forEach(user => {
        const configUsuario = _criarEmocoesDoModelo(_modeloEmocoesSemIds(config));
        const ref = _db().collection('users').doc(user.id).collection('data').doc('emocoes_config');
        batch.set(ref, { value: configUsuario });
        PCF.Sync.definirServidor(`pcf_emocoes_config_${user.id}`, configUsuario);
      });
      await batch.commit();
    }

    await markerRef.set({
      versao: EMOCOES_SYNC_VERSION,
      usuariosAtualizados: users.length,
      administrador: adminId,
      concluidoEm: new Date().toISOString(),
    });
    return true;
  };
  const saveEmocoesConfig = (c) => {
    _set(_ecU(), c);
    _publishEmocoesDefault(c);
  };

  /* ---------- IMC ---------- */
  const _imcU = () => `pcf_imc_${currentUserId()}`;
  // Datas sempre no fuso local do aparelho (toISOString usa UTC e vira o dia às 21h no Brasil)
  const _dataISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const _hojeISO = () => _dataISO(new Date());
  const _calcIMC = (peso, altura) => (altura > 0 && peso > 0) ? peso / (altura * altura) : 0;
  const _normalizeIMC = (raw) => {
    const base = raw || {};
    const registrosRaw = Array.isArray(base.registros) ? base.registros : [];
    const registros = registrosRaw
      .map(r => ({
        id: r.id || _uid(),
        data: r.data || _hojeISO(),
        peso: Number(r.peso) || 0,
        altura: Number(r.altura || base.altura) || 0,
        imc: Number(r.imc) || _calcIMC(Number(r.peso) || 0, Number(r.altura || base.altura) || 0),
      }))
      .filter(r => r.data && r.peso > 0 && r.altura > 0)
      .sort((a, b) => a.data.localeCompare(b.data));
    if (!registros.length && Number(base.peso) > 0 && Number(base.altura) > 0) {
      const altura = Number(base.altura);
      const peso = Number(base.peso);
      registros.push({
        id: _uid(),
        data: base.data || _hojeISO(),
        peso,
        altura,
        imc: _calcIMC(peso, altura),
      });
    }
    const ultimo = registros[registros.length - 1] || null;
    return {
      altura: Number(base.altura || ultimo?.altura) || 0,
      peso: Number(ultimo?.peso || base.peso) || 0,
      registros,
    };
  };
  const getIMC = () => {
    const raw = _get(_imcU()) || { peso: 0, altura: 0, registros: [] };
    const normalizado = _normalizeIMC(raw);
    if (JSON.stringify(raw) !== JSON.stringify(normalizado)) _set(_imcU(), normalizado);
    return normalizado;
  };
  const saveIMC = (d) => _set(_imcU(), _normalizeIMC(d));

  /* ---------- AGENDA / COMPROMISSOS ---------- */
  const _agU = () => `pcf_agenda_${currentUserId()}`;
  const _agCfgU = () => `pcf_agenda_config_${currentUserId()}`;
  const _emitAgendaChange = (type, detail = {}) => {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    window.dispatchEvent(new CustomEvent('pcf:agenda-changed', {
      detail: { type, ...detail }
    }));
  };
  const getAgendaConfig = () => ({ avisoSonoroAtivo: true, ...(_get(_agCfgU()) || {}) });
  const saveAgendaConfig = (config) => _set(_agCfgU(), { ...getAgendaConfig(), ...config });
  const getCompromissos = () => _get(_agU()) || [];
  const saveCompromissos = (c) => {
    _set(_agU(), c);
    _emitAgendaChange('save', { compromissos: c });
  };
  const addCompromisso = (c) => {
    const novo = { id: _uid(), ultimoAvisoChave: null, ...c };
    const all = getCompromissos();
    all.push(novo);
    saveCompromissos(all);
    return all;
  };
  const updateCompromisso = (id, data) => {
    const all = getCompromissos();
    const i = all.findIndex(c => c.id === id);
    if (i >= 0) {
      const anterior = all[i];
      all[i] = { ...all[i], ...data };
      const mudouAgendamento = anterior.data !== all[i].data || anterior.hora !== all[i].hora;
      const virouPendente = anterior.status !== 'Pendente' && all[i].status === 'Pendente';
      if (mudouAgendamento || virouPendente) all[i].ultimoAvisoChave = null;
      if (all[i].status !== 'Pendente') all[i].ultimoAvisoChave = null;
      saveCompromissos(all);
    }
    return all;
  };
  const deleteCompromisso = (id) => {
    const all = getCompromissos().filter(c => c.id !== id);
    saveCompromissos(all);
    return all;
  };

  /* ---------- SAUDE / CONSULTAS E EXAMES ---------- */
  const _seU = () => `pcf_saude_eventos_${currentUserId()}`;
  const getSaudeEventos = () => _get(_seU()) || [];
  const saveSaudeEventos = (eventos) => {
    _set(_seU(), eventos || []);
    _emitAgendaChange('saude-save', { eventos });
  };
  const addSaudeEvento = (evento) => {
    const novo = {
      id: _uid(),
      dataCadastro: _hojeISO(),
      status: 'Pendente',
      agendaAtivo: false,
      ultimoAvisoChave: null,
      ...evento,
    };
    const all = getSaudeEventos();
    all.push(novo);
    saveSaudeEventos(all);
    return all;
  };
  const updateSaudeEvento = (id, data) => {
    const all = getSaudeEventos();
    const i = all.findIndex(e => e.id === id);
    if (i >= 0) {
      const anterior = all[i];
      all[i] = { ...all[i], ...data };
      const mudouAgenda =
        anterior.agendaAtivo !== all[i].agendaAtivo ||
        anterior.data !== all[i].data ||
        anterior.hora !== all[i].hora;
      const virouPendente = anterior.status !== 'Pendente' && all[i].status === 'Pendente';
      if (mudouAgenda || virouPendente) all[i].ultimoAvisoChave = null;
      if (all[i].status !== 'Pendente' || !all[i].agendaAtivo) all[i].ultimoAvisoChave = null;
      saveSaudeEventos(all);
    }
    return all;
  };
  const deleteSaudeEvento = (id) => {
    const all = getSaudeEventos().filter(e => e.id !== id);
    saveSaudeEventos(all);
    return all;
  };

  /* ---------- SAUDE / MEDICAMENTOS E POSOLOGIA ---------- */
  const _smU = () => `pcf_saude_medicamentos_${currentUserId()}`;
  const getSaudeMedicamentos = () => _get(_smU()) || [];
  const saveSaudeMedicamentos = (medicamentos) => {
    _set(_smU(), medicamentos || []);
    _emitAgendaChange('saude-medicamentos-save', { medicamentos });
  };
  const addSaudeMedicamento = (medicamento) => {
    const novo = {
      id: _uid(),
      dataCadastro: _hojeISO(),
      criadoEm: new Date().toISOString(),
      status: 'Em uso',
      agendaAtivo: false,
      ultimoAvisoChave: null,
      ...medicamento,
    };
    const all = getSaudeMedicamentos();
    all.push(novo);
    saveSaudeMedicamentos(all);
    return all;
  };
  const updateSaudeMedicamento = (id, data) => {
    const all = getSaudeMedicamentos();
    const i = all.findIndex(m => m.id === id);
    if (i >= 0) {
      const anterior = all[i];
      all[i] = { ...all[i], ...data };
      const mudouAgenda =
        anterior.agendaAtivo !== all[i].agendaAtivo ||
        anterior.dataInicio !== all[i].dataInicio ||
        anterior.dataFim !== all[i].dataFim ||
        anterior.horarios !== all[i].horarios ||
        anterior.frequencia !== all[i].frequencia;
      const voltouUso = anterior.status !== 'Em uso' && all[i].status === 'Em uso';
      if (mudouAgenda || voltouUso) all[i].ultimoAvisoChave = null;
      if (all[i].status !== 'Em uso' || !all[i].agendaAtivo) all[i].ultimoAvisoChave = null;
      saveSaudeMedicamentos(all);
    }
    return all;
  };
  const deleteSaudeMedicamento = (id) => {
    const all = getSaudeMedicamentos().filter(m => m.id !== id);
    saveSaudeMedicamentos(all);
    return all;
  };

  /* ---------- SAUDE / REGISTRO DE DOSES ---------- */
  // Tudo fica em um único documento do Firestore (limite de 1 MB): guarda os últimos 2 anos.
  const DOSES_RETENCAO_DIAS = 730;
  const _sdU = () => `pcf_saude_doses_${currentUserId()}`;
  const getSaudeDoses = () => _get(_sdU()) || [];
  const saveSaudeDoses = (doses) => {
    const corte = new Date();
    corte.setDate(corte.getDate() - DOSES_RETENCAO_DIAS);
    const corteISO = _dataISO(corte);
    _set(_sdU(), (doses || []).filter(d => d.data >= corteISO));
    window.dispatchEvent(new CustomEvent('pcf:doses-changed'));
  };
  const _ajustarEstoqueMedicamento = (medId, delta) => {
    const med = getSaudeMedicamentos().find(m => m.id === medId);
    if (!med || !delta || typeof med.estoqueQtd !== 'number') return;
    updateSaudeMedicamento(medId, { estoqueQtd: Math.max(0, med.estoqueQtd + delta) });
  };
  const registrarDose = ({ medId, data, hora, status }) => {
    const med = getSaudeMedicamentos().find(m => m.id === medId);
    if (!med) return null;
    const all = getSaudeDoses();
    const i = all.findIndex(d => d.medId === medId && d.data === data && d.hora === hora);
    const qtd = Number(med.qtdPorDose) > 0 ? Number(med.qtdPorDose) : 1;
    const anterior = i >= 0 ? all[i] : null;
    const novo = { id: anterior?.id || _uid(), medId, medNome: med.nome || '', dose: med.dose || '', data, hora, status, qtd, registradoEm: new Date().toISOString() };
    if (anterior) all[i] = novo; else all.push(novo);
    const consumoAntes = anterior?.status === 'tomado' ? (Number(anterior.qtd) || 0) : 0;
    const consumoDepois = status === 'tomado' ? qtd : 0;
    _ajustarEstoqueMedicamento(medId, consumoAntes - consumoDepois);
    saveSaudeDoses(all);
    return novo;
  };
  const desfazerDose = (id) => {
    const all = getSaudeDoses();
    const dose = all.find(d => d.id === id);
    if (!dose) return;
    if (dose.status === 'tomado') _ajustarEstoqueMedicamento(dose.medId, Number(dose.qtd) || 0);
    // Quem desfaz está corrigindo o registro: o aviso da dose volta só depois de 10 minutos
    updateSaudeMedicamento(dose.medId, { adiadoAte: new Date(Date.now() + 10 * 60 * 1000).toISOString() });
    saveSaudeDoses(all.filter(d => d.id !== id));
  };

  /* ---------- SAUDE / SINAIS VITAIS, SINTOMAS, SONO E VACINAS ---------- */
  const _listaSaude = (col) => {
    const key = () => `pcf_${col}_${currentUserId()}`;
    const get = () => _get(key()) || [];
    const save = (arr) => _set(key(), arr || []);
    return {
      get, save,
      add: (item) => { const novo = { id: _uid(), ...item }; save([...get(), novo]); return novo; },
      update: (id, data) => { save(get().map(r => r.id === id ? { ...r, ...data } : r)); },
      remove: (id) => { save(get().filter(r => r.id !== id)); },
    };
  };
  const _sinais = _listaSaude('saude_sinais');
  const _sintomas = _listaSaude('saude_sintomas');
  const _sono = _listaSaude('saude_sono');
  const _vacinas = _listaSaude('saude_vacinas');

  /* ---------- SAUDE / FICHA MEDICA ---------- */
  const _sfU = () => `pcf_saude_ficha_${currentUserId()}`;
  const getSaudeFicha = () => _get(_sfU()) || {};
  const saveSaudeFicha = (ficha) => _set(_sfU(), ficha || {});

  /* ---------- PLANO DE ACAO / 5W2H ---------- */
  const _paU = () => `pcf_plano_acao_${currentUserId()}`;
  const getPlanoAcoes = () => _get(_paU()) || [];
  const savePlanoAcoes = (acoes) => {
    _set(_paU(), acoes);
    _emitAgendaChange('plano-save', { acoes });
  };
  const addPlanoAcao = (acao) => {
    const nova = {
      id: _uid(),
      dataCadastro: _hojeISO(),
      ultimoAvisoChave: null,
      ...acao,
    };
    const all = getPlanoAcoes();
    all.push(nova);
    savePlanoAcoes(all);
    return all;
  };
  const updatePlanoAcao = (id, data) => {
    const all = getPlanoAcoes();
    const i = all.findIndex(a => a.id === id);
    if (i >= 0) {
      const anterior = all[i];
      all[i] = { ...all[i], ...data };
      const mudouAgenda =
        anterior.agendaAtivo !== all[i].agendaAtivo ||
        anterior.whenDate !== all[i].whenDate ||
        anterior.whenTime !== all[i].whenTime;
      const virouPendente = anterior.status !== 'Pendente' && all[i].status === 'Pendente';
      if (mudouAgenda || virouPendente) all[i].ultimoAvisoChave = null;
      if (all[i].status !== 'Pendente' || !all[i].agendaAtivo) all[i].ultimoAvisoChave = null;
      savePlanoAcoes(all);
    }
    return all;
  };
  const deletePlanoAcao = (id) => {
    const all = getPlanoAcoes().filter(a => a.id !== id);
    savePlanoAcoes(all);
    return all;
  };


  const _modeloHabitosDefault = () => {
    const publicado = _cache['pcf_habitos_defaults'];
    return Array.isArray(publicado) ? publicado : HABITOS_DEFAULT;
  };

  const _criarHabitosDoModelo = () => _modeloHabitosDefault().map(({ id, dataCriacao, ...h }) => ({
    id: _uid(),
    dataCriacao: _hojeISO(),
    ...h,
  }));

  /* ---------- SEED DEFAULTS ---------- */
  // forceKeys: quando fornecido, sobrescreve APENAS as chaves listadas; caso contrário, só escreve se vazio
  const _seedDefaults = (userId, forceKeys = null) => {
    const _seedIfEmpty = (key, data) => {
      if (forceKeys !== null) { if (forceKeys.includes(key)) _set(key, data); }
      else { if (_get(key) === null) _set(key, data, { semente: true }); }
    };
    _seedIfEmpty(`pcf_categorias_${userId}`, PCF.StoreDefaults.categorias());

    const emoConfig = PCF.StoreDefaults.emocoesConfig();
    _cache['pcf_emocoes_catalogo_codigo'] = _modeloEmocoesSemIds(emoConfig);
    const emocoesPublicadas = _cache['pcf_emocoes_defaults'];
    _seedIfEmpty(
      `pcf_emocoes_config_${userId}`,
      Array.isArray(emocoesPublicadas) ? _criarEmocoesDoModelo(emocoesPublicadas) : emoConfig
    );

    _seedIfEmpty(`pcf_habitos_${userId}`, _criarHabitosDoModelo());

    _seedIfEmpty(`pcf_virtudes_config_${userId}`, PCF.StoreDefaults.virtudes());

    const frases = PCF.StoreDefaults.frases();
    const frasesKey = `pcf_frases_${userId}`;
    _seedIfEmpty(frasesKey, frases);
    const frasesAtuais = _get(frasesKey) || [];
    if (!frasesAtuais.some(f => f.categoria === 'Vida Feliz')) {
      _set(frasesKey, [...frasesAtuais, ...frases.filter(f => f.categoria === 'Vida Feliz')]);
    }

    _seedIfEmpty(`pcf_rodavida_config_${userId}`, _copiar(RODA_VIDA_CONFIG_DEFAULT));

    // Linha do tempo: sempre começa na data de nascimento do perfil.
    const perfil = getUserById(userId) || {};
    const nascimento = perfil.dataNascimento || '';
    const eventosBase = nascimento ? [{
      id: _uid(), dataInicio: nascimento, dataFim: '', titulo: 'Meu nascimento',
      descricao: `Início da história de vida de ${perfil.nome || 'usuário'}.`,
      categoria: 'Família', local: '', destaque: true, origem: 'cadastro'
    }] : [];
    _seedIfEmpty(`pcf_linha_tempo_${userId}`, eventosBase);
  };

  /* ---------- RESTAURAR PADRÕES (por tipo) ---------- */
  const restoreDefaultCategorias    = () => { const uid = currentUserId(); _seedDefaults(uid, [`pcf_categorias_${uid}`]); };
  const restoreDefaultEmocoesConfig = () => {
    const publicadas = _cache['pcf_emocoes_defaults'];
    if (Array.isArray(publicadas)) {
      saveEmocoesConfig(_criarEmocoesDoModelo(publicadas));
      return;
    }
    // O administrador responsável é a origem do padrão. Na ausência de um
    // modelo global, preserva e publica a configuração dele em vez de aplicar
    // o catálogo fixo antigo e apagar emoções recém-cadastradas.
    if (_publicaPadroes) {
      _publishEmocoesDefault(getEmocoesConfig());
      return;
    }
    const uid = currentUserId();
    _seedDefaults(uid, [`pcf_emocoes_config_${uid}`]);
  };
  const restoreDefaultHabitos       = () => saveHabitos(_criarHabitosDoModelo());
  const restoreDefaultFrases        = () => { const uid = currentUserId(); _seedDefaults(uid, [`pcf_frases_${uid}`]); };
  const restoreDefaultVirtudes      = () => { const uid = currentUserId(); _seedDefaults(uid, [`pcf_virtudes_config_${uid}`]); };

  /* ---------- HÁBITOS ---------- */
  const _hkU = () => `pcf_habitos_${currentUserId()}`;
  const _nomeHabitoNormalizado = (nome) => String(nome || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const getHabitos = () => {
    const key = _hkU();
    const atuais = _get(key) || [];
    let mudou = false;
    const normalizados = atuais.map(h => {
      const padrao = HABITOS_DEFAULT.find(p =>
        p.chavePadrao === h.chavePadrao ||
        _nomeHabitoNormalizado(p.nome) === _nomeHabitoNormalizado(h.nome)
      );
      if (!padrao) return h;
      const complemento = {};
      ['chavePadrao', 'tipoExecucao', 'metaDiaria', 'duracaoMinutos'].forEach(campo => {
        if (h[campo] === undefined || h[campo] === null || h[campo] === '') {
          complemento[campo] = padrao[campo];
          mudou = true;
        }
      });
      return Object.keys(complemento).length ? { ...h, ...complemento } : h;
    });
    if (mudou) _set(key, normalizados);
    return normalizados;
  };

  const _publishHabitosDefault = (habitos) => {
    if (!_publicaPadroes) return;
    const modelo = habitos.map(({ id, dataCriacao, ...parametros }) => ({ ...parametros }));
    _cache['pcf_habitos_defaults'] = modelo;
    _db().collection('meta').doc(HABITOS_DEFAULT_DOC).set({
      value: modelo,
      administrador: (getUserById(currentUserId())?.nome || '').trim(),
      responsavelUid: currentUserId(),
      atualizadoEm: new Date().toISOString(),
    }).catch(err => console.warn('[PCF] Firestore hábitos padrão:', err.message));
  };

  const saveHabitos = (h) => {
    _set(_hkU(), h);
    _publishHabitosDefault(h);
  };
  const addHabito = (h) => { const all = getHabitos(); all.push({ id: _uid(), dataCriacao: _hojeISO(), ...h }); saveHabitos(all); return all; };
  const updateHabito = (id, data) => { const all = getHabitos(); const i = all.findIndex(h => h.id === id); if (i >= 0) { all[i] = { ...all[i], ...data }; saveHabitos(all); } return all; };
  const deleteHabito = (id) => { const all = getHabitos().filter(h => h.id !== id); saveHabitos(all); return all; };

  /* ---------- REGISTROS DIÁRIOS DE HÁBITOS ---------- */
  const _rhkU = () => `pcf_reg_habitos_${currentUserId()}`;
  const getRegistrosHabitos = () => _get(_rhkU()) || [];
  const saveRegistrosHabitos = (r) => _set(_rhkU(), r);
  const upsertRegistroHabito = (r) => {
    const all = getRegistrosHabitos();
    const i = all.findIndex(x => x.habitoId === r.habitoId && x.data === r.data);
    if (i >= 0) { all[i] = { ...all[i], ...r }; } else { all.push({ id: _uid(), ...r }); }
    saveRegistrosHabitos(all);
    return all;
  };
  const deleteRegistroHabito = (id) => { const all = getRegistrosHabitos().filter(r => r.id !== id); saveRegistrosHabitos(all); return all; };

  /* ---------- FRASES / MENSAGENS DO DIA ---------- */
  const _fkU = () => `pcf_frases_${currentUserId()}`;
  const getFrases = () => _get(_fkU()) || [];
  const saveFrases = (f) => _set(_fkU(), f);
  const addFrase = (f) => { const all = getFrases(); all.push({ id: _uid(), ...f }); saveFrases(all); return all; };
  const updateFrase = (id, data) => { const all = getFrases(); const i = all.findIndex(f => f.id === id); if (i >= 0) { all[i] = { ...all[i], ...data }; saveFrases(all); } return all; };
  const deleteFrase = (id) => { const all = getFrases().filter(f => f.id !== id); saveFrases(all); return all; };

  /* ---------- CONTATOS PESSOAIS ---------- */
  const _ctkU = () => `pcf_contatos_${currentUserId()}`;
  const getContatos = () => _get(_ctkU()) || [];
  const saveContatos = (c) => _set(_ctkU(), c);
  const addContato = (c) => { const all = getContatos(); all.push({ id: _uid(), dataCadastro: _hojeISO(), ...c }); saveContatos(all); return all; };
  const updateContato = (id, data) => { const all = getContatos(); const i = all.findIndex(c => c.id === id); if (i >= 0) { all[i] = { ...all[i], ...data }; saveContatos(all); } return all; };
  const deleteContato = (id) => { const all = getContatos().filter(c => c.id !== id); saveContatos(all); return all; };

  /* ---------- DIÁRIO TABS (sugestões de reflexão) ---------- */
  const _dtU = () => `pcf_diario_tabs_${currentUserId()}`;
  const getDiarioTabs = () => _get(_dtU()) || DIARIO_TABS_DEFAULT;
  const saveDiarioTabs = (tabs) => _set(_dtU(), tabs);

  /* ---------- RODA DA VIDA CONFIG ---------- */
  const _rvCfgU = () => `pcf_rodavida_config_${currentUserId()}`;
  const getRodaVidaConfig = () => _get(_rvCfgU()) || RODA_VIDA_CONFIG_DEFAULT;
  const saveRodaVidaConfig = (cfg) => _set(_rvCfgU(), cfg);

  /* ---------- DIÁRIO PESSOAL ---------- */
  const _dkU = () => `pcf_diario_${currentUserId()}`;
  const getDiario = () => _get(_dkU()) || [];
  const saveDiario = (arr) => _set(_dkU(), arr);

  /* ---------- RODA DA VIDA REGISTROS ---------- */
  const _rvRegU = () => `pcf_rodavida_reg_${currentUserId()}`;
  const getRodaVidaRegistros = () => _get(_rvRegU()) || [];
  const saveRodaVidaRegistros = (regs) => _set(_rvRegU(), regs);
  const deleteRodaVidaRegistro = (id) => { const all = getRodaVidaRegistros().filter(r => r.id !== id); saveRodaVidaRegistros(all); return all; };

  /* ---------- VIRTUDES CONFIG ---------- */
  const _vcU = () => `pcf_virtudes_config_${currentUserId()}`;
  const getVirtudesConfig = () => _get(_vcU()) || [];
  const saveVirtudesConfig = (v) => _set(_vcU(), v);
  const addVirtude = (v) => { const all = getVirtudesConfig(); all.push({ id: _uid(), ativo: true, ...v }); saveVirtudesConfig(all); return all; };
  const updateVirtude = (id, data) => { const all = getVirtudesConfig(); const i = all.findIndex(v => v.id === id); if (i >= 0) { all[i] = { ...all[i], ...data }; saveVirtudesConfig(all); } return all; };
  const deleteVirtude = (id) => { const all = getVirtudesConfig().filter(v => v.id !== id); saveVirtudesConfig(all); return all; };

  /* ---------- ENTRETENIMENTO: CAÇA-PALAVRAS ---------- */
  const _jpwU = () => `pcf_jogo_palavras_${currentUserId()}`;
  const _jpwStateU = () => `pcf_jogo_palavras_estado_${currentUserId()}`;
  const getJogoPalavras = () => _get(_jpwU()) || [];
  const saveJogoPalavras = (arr) => _set(_jpwU(), arr || []);
  const addJogoPalavra = (item) => { const all = getJogoPalavras(); all.push({ id: _uid(), ativo: true, ...item }); saveJogoPalavras(all); return all; };
  const updateJogoPalavra = (id, data) => { const all = getJogoPalavras(); const i = all.findIndex(p => p.id === id); if (i >= 0) { all[i] = { ...all[i], ...data }; saveJogoPalavras(all); } return all; };
  const deleteJogoPalavra = (id) => { const all = getJogoPalavras().filter(p => p.id !== id); saveJogoPalavras(all); return all; };
  const _normalizeJogoPalavrasEstado = (state) => {
    if (!state) return null;
    const copy = { ...state };
    if (Array.isArray(copy.gridRows)) copy.grid = copy.gridRows.map(row => String(row).split(''));
    if (Array.isArray(copy.words)) {
      copy.words = copy.words.map(word => ({
        ...word,
        cells: Array.isArray(word.cells) ? word.cells : String(word.cellsText || '').split('|').filter(Boolean),
      }));
    }
    return copy;
  };
  const _serializeJogoPalavrasEstado = (state) => {
    if (!state) return null;
    const copy = { ...state };
    if (Array.isArray(copy.grid)) {
      copy.gridRows = copy.grid.map(row => Array.isArray(row) ? row.join('') : String(row || ''));
      delete copy.grid;
    }
    if (Array.isArray(copy.words)) {
      copy.words = copy.words.map(word => {
        const item = { ...word };
        if (Array.isArray(item.cells)) {
          item.cellsText = item.cells.join('|');
          delete item.cells;
        }
        return item;
      });
    }
    return copy;
  };
  /* ---------- ENTRETENIMENTO: HISTÓRICO DE PARTIDAS ---------- */
  const _jhU = () => `pcf_jogos_historico_${currentUserId()}`;
  const JOGOS_HISTORICO_MAX = 500;
  const getJogosHistorico = () => _get(_jhU()) || [];
  const addJogoHistorico = (item) => {
    const all = [...getJogosHistorico(), { id: _uid(), data: _hojeISO(), ...item }];
    _set(_jhU(), all.slice(-JOGOS_HISTORICO_MAX));
    return all;
  };

  const getJogoPalavrasEstado = () => _normalizeJogoPalavrasEstado(_get(_jpwStateU()));
  const saveJogoPalavrasEstado = (state) => _set(_jpwStateU(), _serializeJogoPalavrasEstado(state));

  /* ---------- VIRTUDES REGISTROS ---------- */
  const _vrU = () => `pcf_virtudes_reg_${currentUserId()}`;
  const getVirtudesReg = () => _get(_vrU()) || [];
  const saveVirtudesReg = (r) => _set(_vrU(), r);
  const toggleVirtude = (virtudeId, data) => {
    const hoje = data || _hojeISO();
    const all = getVirtudesReg();
    const idx = all.findIndex(r => r.virtudeId === virtudeId && r.data === hoje);
    if (idx >= 0) { all.splice(idx, 1); }
    else { all.push({ id: _uid(), virtudeId, data: hoje }); }
    saveVirtudesReg(all);
    return all;
  };
  const deleteVirtudReg = (id) => { const all = getVirtudesReg().filter(r => r.id !== id); saveVirtudesReg(all); return all; };

  PCF.Sync.iniciar({ cache: _cache, colecoes: DATA_COLS, parseKey: _parseKey });

  return {
    loadAll, registerSelf, loginWithGoogle,
    getUsers, getUserById, createUser, updateUser, deleteUser, alterarSenha, temSenha,
    getSession, clearSession, limparMemoria, saindo, currentUserId, currentUserIsAdmin,
    getLinhaTempo, saveLinhaTempo, addEventoLinhaTempo, updateEventoLinhaTempo, deleteEventoLinhaTempo,
    getTransacoes, saveTransacoes, addTransacao, updateTransacao, deleteTransacao, addTransacoesLote,
    getFiltrosFinanceiro, saveFiltrosFinanceiro,
    getCategorias, saveCategorias, addCategoria, updateCategoria, deleteCategoria,
    getEmocoes, saveEmocoes, addEmocao, updateEmocao, deleteEmocao,
    getEmocoesConfig, saveEmocoesConfig,
    getIMC, saveIMC,
    getAtividadesUsuario, registrarAtividade,
    registrarUsoFuncionalidade, getRelatorioUsoFuncionalidades,
    getAgendaConfig, saveAgendaConfig,
    getSaudeEventos, saveSaudeEventos, addSaudeEvento, updateSaudeEvento, deleteSaudeEvento,
    getSaudeMedicamentos, saveSaudeMedicamentos, addSaudeMedicamento, updateSaudeMedicamento, deleteSaudeMedicamento,
    getSaudeDoses, saveSaudeDoses, registrarDose, desfazerDose,
    getSaudeFicha, saveSaudeFicha,
    getSaudeSinais: _sinais.get, addSaudeSinal: _sinais.add, updateSaudeSinal: _sinais.update, deleteSaudeSinal: _sinais.remove,
    getSaudeSintomas: _sintomas.get, addSaudeSintoma: _sintomas.add, updateSaudeSintoma: _sintomas.update, deleteSaudeSintoma: _sintomas.remove,
    getSaudeSono: _sono.get, saveSaudeSono: _sono.save, deleteSaudeSono: _sono.remove,
    getSaudeVacinas: _vacinas.get, addSaudeVacina: _vacinas.add, updateSaudeVacina: _vacinas.update, deleteSaudeVacina: _vacinas.remove,
    getCompromissos, saveCompromissos, addCompromisso, updateCompromisso, deleteCompromisso,
    getPlanoAcoes, savePlanoAcoes, addPlanoAcao, updatePlanoAcao, deletePlanoAcao,
    getHabitos, saveHabitos, addHabito, updateHabito, deleteHabito,
    getRegistrosHabitos, saveRegistrosHabitos, upsertRegistroHabito, deleteRegistroHabito,
    getFrases, saveFrases, addFrase, updateFrase, deleteFrase,
    getContatos, saveContatos, addContato, updateContato, deleteContato,
    getDiarioTabs, saveDiarioTabs,
    getDiario, saveDiario,
    getRodaVidaConfig, saveRodaVidaConfig,
    getRodaVidaRegistros, saveRodaVidaRegistros, deleteRodaVidaRegistro,
    getVirtudesConfig, saveVirtudesConfig, addVirtude, updateVirtude, deleteVirtude,
    getJogoPalavras, saveJogoPalavras, addJogoPalavra, updateJogoPalavra, deleteJogoPalavra,
    getJogoPalavrasEstado, saveJogoPalavrasEstado,
    getJogosHistorico, addJogoHistorico,
    getVirtudesReg, saveVirtudesReg, toggleVirtude, deleteVirtudReg,
    restoreDefaultCategorias, restoreDefaultEmocoesConfig, restoreDefaultHabitos, restoreDefaultFrases, restoreDefaultVirtudes,
    _uid,
  };
})();
