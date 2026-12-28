/* ========================================================
   PCF - sync.js — Sincronização dos dados com o Firestore

   Cada coleção do usuário é um único documento { value, rev }. Para que um aparelho
   não apague o que outro gravou, toda gravação compara três versões:
     base   = o que este aparelho tinha recebido do servidor
     meu    = o que está na tela agora
     remoto = o que está no servidor neste momento
   e envia a junção das três dentro de uma transação.

   Mudanças vindas de outro aparelho ficam em espera até a próxima troca de tela
   (aplicarRemotos): as telas guardam cópias dos dados e não podem ser trocadas no meio do uso.
   Sem conexão, as alterações ficam guardadas no aparelho e são enviadas depois.
   ======================================================== */
window.PCF = window.PCF || {};

PCF.Sync = (() => {
  /* ==================== JUNÇÃO DE DADOS ==================== */
  // Texto igual para dados iguais: o Firestore devolve os campos em outra ordem
  const _texto = (v) => {
    if (Array.isArray(v)) return `[${v.map(i => _texto(i ?? null)).join(',')}]`;
    if (v && typeof v === 'object') {
      return `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${_texto(v[k])}`).join(',')}}`;
    }
    return JSON.stringify(v ?? null);
  };
  const igual = (a, b) => a === b || _texto(a) === _texto(b);
  const _clonar = (v) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)));
  const _ehObjeto = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

  // Coleções em que o registro é único por mais de um campo, e não só pelo id
  const CHAVES = {
    diario: r => `${r.data}|${r.tipo || 'diario'}`,
    reg_habitos: r => `${r.habitoId}|${r.data}`,
    virtudes_reg: r => `${r.virtudeId}|${r.data}`,
    saude_doses: r => `${r.medId}|${r.data}|${r.hora}`,
  };
  // Estado de um jogo em andamento: misturar dois aparelhos criaria uma partida inválida
  const INDIVISIVEIS = new Set(['jogo_palavras_estado', 'financeiro_filtros']);

  // Forma de identificar os itens que serve para as três listas; undefined quando não há
  const _identificador = (listas, col) => [CHAVES[col], r => r.id, r => r.nome].filter(Boolean).find(chave =>
    listas.every(lista => {
      const chaves = lista.map(r => (_ehObjeto(r) ? chave(r) : undefined));
      return chaves.every(k => k !== undefined && k !== null && k !== '') && new Set(chaves).size === chaves.length;
    }));

  const _mesclarListas = (base, meu, remoto, col) => {
    const chave = _identificador([base, meu, remoto], col);
    if (!chave) return meu;
    const mapa = (lista) => new Map(lista.map(r => [chave(r), r]));
    const [naBase, noMeu, noRemoto] = [mapa(base), mapa(meu), mapa(remoto)];
    const final = [];
    noMeu.forEach((item, k) => {
      if (noRemoto.has(k)) final.push(mesclar(naBase.get(k), item, noRemoto.get(k)));
      // Fora do servidor: é novo aqui, ou foi apagado lá (só volta se foi alterado aqui)
      else if (!naBase.has(k) || !igual(item, naBase.get(k))) final.push(item);
    });
    // Só no servidor: é novo lá, a menos que tenha sido apagado aqui
    noRemoto.forEach((item, k) => { if (!noMeu.has(k) && !naBase.has(k)) final.push(item); });
    return final;
  };

  // Junta as três versões. No mesmo campo alterado nos dois lados, vale o deste aparelho.
  const mesclar = (base, meu, remoto, col) => {
    if (igual(remoto, base)) return meu;
    if (igual(meu, base)) return remoto;
    if (igual(meu, remoto) || INDIVISIVEIS.has(col)) return meu;
    if (Array.isArray(meu) && Array.isArray(remoto)) {
      return _mesclarListas(Array.isArray(base) ? base : [], meu, remoto, col);
    }
    if (_ehObjeto(meu) && _ehObjeto(remoto)) {
      const b = _ehObjeto(base) ? base : {};
      const final = {};
      new Set([...Object.keys(remoto), ...Object.keys(meu)]).forEach(k => {
        const v = mesclar(b[k], meu[k], remoto[k]);
        if (v !== undefined) final[k] = v;
      });
      return final;
    }
    return meu;
  };

  /* ==================== ESTADO ==================== */
  let _cache = {};
  let _colecoes = [];
  let _parseKey = () => null;
  let _uid = null;
  let _sessao = 0;            // muda a cada entrada/saída: descarta respostas atrasadas
  let _pararEscuta = null;
  let _temGuardados = false;
  let _erro = null;           // { offline, msg } da última tentativa que falhou
  const _base = {};           // key → versão do servidor da qual o cache deriva
  const _rev = {};            // key → revisão mais nova já vista
  const _remotos = {};        // key → { valor } recebido e ainda não aplicado
  const _sujos = {};          // key → { semente } com alteração a enviar
  const _enviando = {};       // key → true enquanto a transação está em andamento

  // Mudanças que não precisam de aviso na tela
  const SILENCIOSAS = new Set(['uso_funcionalidades', 'atividades', 'financeiro_filtros', 'jogos_historico', 'jogo_palavras_estado']);

  const _db = () => PCF.Firebase.db;
  const _colecao = (uid) => _db().collection('users').doc(uid).collection('data');
  const _chaveLocal = (uid) => `pcf_pendentes_${uid}`;
  const _chaveCopia = (uid) => `pcf_copia_${uid}`;
  const _local = {
    ler: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    gravar: (k, v) => { try { localStorage.setItem(k, v); return true; } catch { return false; } },
    apagar: (k) => { try { localStorage.removeItem(k); } catch { /* armazenamento bloqueado */ } },
  };

  const _pendentes = () => [...new Set([...Object.keys(_sujos), ...Object.keys(_enviando)])];
  const situacao = () => ({
    pendentes: _pendentes().length,
    erro: _erro,
    atualizacoes: Object.keys(_remotos).some(k => !SILENCIOSAS.has(_parseKey(k).col)),
  });
  const _avisar = () => window.dispatchEvent(new CustomEvent('pcf:sync', { detail: situacao() }));

  /* ---- Alterações ainda não enviadas sobrevivem ao fechamento da página ---- */
  const _guardar = () => {
    if (!_uid) return true;
    const pendentes = _pendentes();
    if (!pendentes.length) {
      if (_temGuardados) _local.apagar(_chaveLocal(_uid));
      _temGuardados = false;
      return true;
    }
    const dados = {};
    pendentes.forEach(k => {
      dados[k] = { base: _base[k] ?? null, meu: _cache[k] ?? null, semente: !!_sujos[k]?.semente };
    });
    _temGuardados = true;
    return _local.gravar(_chaveLocal(_uid), JSON.stringify(dados));
  };

  /* ==================== ENVIO ==================== */
  const _receber = (key, valor) => {
    if (igual(valor, _base[key])) delete _remotos[key];
    else _remotos[key] = { valor };
  };

  const _transacao = ({ col, uid }, base, meu, semente) => {
    const ref = _colecao(uid).doc(col);
    return _db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const dados = snap.exists ? snap.data() : null;
      const remoto = dados?.value ?? null;
      const revAtual = Number(dados?.rev) || 0;
      if (semente && remoto !== null) return { final: remoto, rev: revAtual };
      const final = _clonar(mesclar(base, meu, remoto, col));
      if (dados && igual(final, remoto)) return { final, rev: revAtual };
      // Baseada na hora: continua crescendo mesmo se uma versão antiga do app gravar sem rev
      const rev = Math.max(Date.now(), revAtual + 1);
      tx.set(ref, { value: final, rev });
      return { final, rev };
    });
  };

  const _enviar = async (key) => {
    if (_enviando[key]) return;
    const sessao = _sessao;
    const alvo = _parseKey(key);
    _enviando[key] = true;
    try {
      while (_sujos[key]) {
        const { semente } = _sujos[key];
        delete _sujos[key];
        const meu = _clonar(_cache[key]);
        try {
          if (navigator.onLine === false) throw Object.assign(new Error('Sem conexão'), { code: 'unavailable' });
          const { final, rev } = await _transacao(alvo, _base[key] ?? null, meu, semente);
          if (sessao !== _sessao) return;
          // O cache deriva de "meu"; o que veio a mais do servidor espera a próxima troca de tela
          _base[key] = meu;
          if (rev >= (_rev[key] || 0)) {
            _rev[key] = rev;
            _receber(key, final);
          } else if (_remotos[key]) {
            _receber(key, _remotos[key].valor);
          }
        } catch (err) {
          if (sessao !== _sessao) return;
          _sujos[key] = _sujos[key] || { semente };
          const offline = err.code === 'unavailable' || navigator.onLine === false;
          _erro = { offline, msg: offline ? '' : `${alvo.col}: ${err.message}` };
          console.warn('[PCF] Gravação pendente:', alvo.col, err.message);
          break;
        }
      }
    } finally {
      if (sessao === _sessao) {
        delete _enviando[key];
        if (_erro && !_pendentes().length) _erro = null;
        if (_erro || _temGuardados) {
          if (!_guardar() && _erro) _erro.semEspaco = true;
        }
        _avisar();
      }
    }
  };

  const gravar = (key, { semente = false } = {}) => {
    _sujos[key] = { semente };
    _enviar(key);
  };

  const tentarNovamente = () => { if (_uid) Object.keys(_sujos).forEach(_enviar); };

  /* ==================== RECEBIMENTO ==================== */
  const _escutar = (uid) => {
    const sessao = _sessao;
    let tudo = true; // primeira resposta do servidor: confere todos os documentos
    _pararEscuta = _colecao(uid).onSnapshot({ includeMetadataChanges: true }, (snap) => {
      if (sessao !== _sessao) return;
      if (snap.metadata.fromCache) { tudo = true; return; }
      const docs = tudo ? snap.docs : snap.docChanges().filter(c => c.type !== 'removed').map(c => c.doc);
      tudo = false;
      docs.forEach(doc => {
        if (!_colecoes.includes(doc.id) || doc.metadata.hasPendingWrites) return;
        const key = `pcf_${doc.id}_${uid}`;
        const { value = null, rev } = doc.data();
        // Registro de acessos: nenhuma tela guarda cópia, pode ser trocado na hora
        if (doc.id === 'atividades') { _cache[key] = value; return; }
        if (rev && rev < (_rev[key] || 0)) return;
        _rev[key] = rev || 0;
        if (_enviando[key]) _remotos[key] = { valor: value };
        else _receber(key, value);
      });
      _avisar();
    }, err => console.warn('[PCF] Escuta de alterações:', err.message));
  };

  // Chamado antes de desenhar uma tela: traz para o cache o que chegou de outros aparelhos
  const aplicarRemotos = () => {
    let mudou = false;
    Object.keys(_remotos).forEach(key => {
      if (_sujos[key] || _enviando[key]) return; // o envio em andamento já faz a junção
      _cache[key] = _remotos[key].valor;
      _base[key] = _clonar(_remotos[key].valor);
      delete _remotos[key];
      mudou = true;
    });
    if (mudou) _avisar();
  };

  // Valor gravado no servidor por fora do sync (ex.: lote do administrador)
  const definirServidor = (key, valor) => {
    _cache[key] = valor;
    _base[key] = _clonar(valor);
    delete _remotos[key];
  };

  /* ==================== ENTRADA E SAÍDA ==================== */
  const encerrar = () => {
    if (_uid) _guardar();
    _sessao += 1;
    _pararEscuta?.();
    _pararEscuta = null;
    _uid = null;
    _erro = null;
    _temGuardados = false;
    [_base, _rev, _remotos, _sujos, _enviando].forEach(o => Object.keys(o).forEach(k => delete o[k]));
    _avisar();
  };

  const carregar = async (uid) => {
    encerrar();
    const sessao = _sessao;
    const snap = await _colecao(uid).get();
    if (sessao !== _sessao) return { offline: true };
    const offline = snap.metadata.fromCache;
    // Sem cópia completa no aparelho, uma lista vazia não significa que o usuário não tem dados
    if (offline && (snap.empty || !_local.ler(_chaveCopia(uid)))) {
      throw new Error('Sem conexão com a internet. Conecte-se e recarregue a página.');
    }
    if (!offline) _local.gravar(_chaveCopia(uid), '1');

    _uid = uid;
    const docs = Object.fromEntries(snap.docs.map(d => [d.id, d.data()]));
    _colecoes.forEach(col => {
      const key = `pcf_${col}_${uid}`;
      _cache[key] = docs[col]?.value ?? null;
      _base[key] = _clonar(_cache[key]);
      _rev[key] = Number(docs[col]?.rev) || 0;
    });

    let guardados = null;
    try { guardados = JSON.parse(_local.ler(_chaveLocal(uid)) || 'null'); } catch { /* cópia ilegível */ }
    Object.entries(guardados || {}).forEach(([key, { base, meu, semente }]) => {
      const alvo = _parseKey(key);
      if (!alvo) return;
      _temGuardados = true;
      const servidor = _base[key] ?? null;
      if (semente && servidor !== null) return;
      _cache[key] = _clonar(mesclar(base, meu, servidor, alvo.col));
      if (!igual(_cache[key], servidor)) gravar(key, { semente });
    });
    _guardar();
    _escutar(uid);
    return { offline };
  };

  const iniciar = ({ cache, colecoes, parseKey }) => {
    _cache = cache;
    _colecoes = colecoes;
    _parseKey = parseKey;
    window.addEventListener('online', tentarNovamente);
    setInterval(tentarNovamente, 30000);
    window.addEventListener('pagehide', _guardar);
    document.addEventListener('visibilitychange', () => { if (document.hidden) _guardar(); });
  };

  return { iniciar, carregar, encerrar, gravar, aplicarRemotos, definirServidor, tentarNovamente, situacao, mesclar, igual };
})();
