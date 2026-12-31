// Ortak oda eşitlemesi ve hesap (Firebase). Ekrana dokunmaz; arayüz index.html içindedir.
//
// Yapı:  groups/{oda}                        ad, davet kodu, kurucu (owner), üyeler
//        groups/{oda}/people|expenses|payments/{kayıt}
//        groups/{oda}/periods/{dönem}        kapatılmış dönemin kayıtlarının kopyası
//        groups/{oda}/items/{ürün}           alışveriş listesi; geçmişi, geri alması ve yedeği yoktur
//        users/{kullanıcı}                   hesabı olanların oda listesi
// Her kayıt ayrı belgedir: iki kişi aynı anda giriş yapınca birbirini ezmez.
// Kayıt belgesinde arayüzün gördüğü alanlara ek olarak şunlar durur: `deleted` (silinen kayıt yalnızca işaretlenir),
// `history` ([{ by, at, type, value }], sona eklenen değişiklik izleri) ve `updatedAt` (sunucu saati).
// Üye kaydı: { name, role: 'admin' | 'member', personId }. Yetkileri firestore.rules uygular.
//
// vendor/firebase.js, firebase 13.x paketinden esbuild ile (--format=iife --global-name=firebaseSdk) üretilir ve
// yalnızca aşağıda `sdk.` ile kullanılan işlevleri içerir. Oda ve hesap kullanmayanlarda hiç çalıştırılmaz.

// Ağır dosyalar sayfayla birlikte değil, ilk gerektiğinde yüklenir (index.html PDF ve karekod için de kullanır).
const scriptLoads = new Map();
function loadScript(src) {
  if (!scriptLoads.has(src)) {
    scriptLoads.set(src, new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.onload = resolve;
      script.onerror = () => { script.remove(); scriptLoads.delete(src); reject(new Error(`${src} yüklenemedi`)); };
      document.head.append(script);
    }));
  }
  return scriptLoads.get(src);
}

const GroupSync = (() => {
  // Bu ayarlar gizli değildir; verileri güvenlik kuralları korur.
  const CONFIG = {
    apiKey: 'AIzaSyDQrpbrfndEQp2UC7XNN3LdbjI7YagHZSE',
    authDomain: 'borcpay.firebaseapp.com',
    projectId: 'borcpay',
    storageBucket: 'borcpay.firebasestorage.app',
    messagingSenderId: '369823140779',
    appId: '1:369823140779:web:a7559f5ca5deb8233ae0ee'
  };
  // Dosya yeniden üretilince ?v= değişmeli; aynı adres sw.js içinde de geçer.
  const FIREBASE_URL = 'vendor/firebase.js?v=13.5.1';
  const COLLECTIONS = ['people', 'expenses', 'payments'];
  const BATCH_SIZE = 100;
  const TIMEOUT_MS = 20000;

  let started = null;
  let opened = null;     // Açık odanın son belgeleri: { id, docs }
  let switching = false; // Bu sekme hesap değiştiriyor.

  function connect(app, persistence, settings) {
    const { sdk } = start;
    const auth = sdk.initializeAuth(app, { persistence });
    const db = sdk.initializeFirestore(app, settings);
    const emulator = window.BORCPAY_EMULATOR; // Yalnızca yerel testlerde tanımlanır.
    if (emulator) {
      sdk.connectAuthEmulator(auth, `http://127.0.0.1:${emulator.auth}`, { disableWarnings: true });
      sdk.connectFirestoreEmulator(db, '127.0.0.1', emulator.firestore);
    }
    auth.languageCode = 'tr';
    return { auth, db };
  }

  // Bağlantıyı ilk ihtiyaçta kurar. Başarısız olursa sonraki çağrı yeniden dener.
  function start() {
    if (!started) {
      started = (async () => {
        await loadScript(FIREBASE_URL);
        const sdk = start.sdk = window.firebaseSdk;
        if (!start.app) {
          start.app = connect(sdk.initializeApp(CONFIG), [sdk.indexedDBLocalPersistence, sdk.browserLocalPersistence], {
            localCache: sdk.persistentLocalCache({ tabManager: sdk.persistentMultipleTabManager() })
          });
        }
        const { auth, db } = start.app;
        await auth.authStateReady();
        if (!auth.currentUser) await sdk.signInAnonymously(auth);
        if (!start.uid) {
          start.uid = auth.currentUser.uid;
          // Başka sekmede hesap değiştiyse bu sekme eski kimlikle kalmasın.
          sdk.onAuthStateChanged(auth, (user) => {
            if (!switching && (user && user.uid) !== start.uid) location.reload();
          });
        }
        return { sdk, auth, db };
      })();
      started.catch(() => { started = null; });
    }
    return started.then(app => ({ ...app, uid: app.auth.currentUser.uid }));
  }

  // Firestore, bağlantı yokken yazmayı süresiz bekletir. Sonucu görmesi gereken işlemler süreyle sınırlanır.
  function withTimeout(promise) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('Zaman aşımı'), { code: 'unavailable' })), TIMEOUT_MS);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function newInviteCode() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  }

  // Değişiklik izine de yazılan içerik. Alanlar firestore.rules ile aynı olmalı.
  const CONTENT = {
    people: ({ name }) => ({ name }),
    expenses: ({ title, amount, payers, splitMode, consumerIds, shares, date }) =>
      ({ title, amount, payers, splitMode, consumerIds, shares, date }),
    payments: ({ fromId, toId, amount, date, status }) => ({ fromId, toId, amount, date, status: status || '' })
  };
  const plain = (value) => JSON.parse(JSON.stringify(value));

  function openedDoc(roomId, col, id) {
    const snapshot = opened && opened.id === roomId && opened.docs[col];
    const found = snapshot && snapshot.docs.find(d => d.id === id);
    return found && found.data();
  }

  // Yazılacak alanlar. old: belgenin şimdiki hâli, yeni belgede boştur.
  function trackedFields({ sdk, uid }, col, content, { type, at, old }) {
    const traces = [{ by: uid, at, type, value: content }];
    // v2.3'ten önceki kayıtların geçmişi yoktur; ilk değişiklikte önceki içerik de saklanır.
    if (old && !old.history) {
      traces.unshift({ by: old.createdBy || '', at: old.createdAt || '', type: 'add', value: plain(CONTENT[col](old)) });
    }
    const { status, ...fields } = content;
    return {
      ...fields,
      ...(status && { status }),
      history: old ? sdk.arrayUnion(...traces) : traces,
      updatedAt: sdk.serverTimestamp()
    };
  }

  function addChange(app, batch, roomId, at, { col, id, value, previous }) {
    const ref = app.sdk.doc(app.db, 'groups', roomId, col, id);
    const old = openedDoc(roomId, col, id);
    const type = !value ? 'delete' : previous ? 'edit' : old ? 'restore' : 'add';
    const content = plain(CONTENT[col](value || previous));
    // Yanıtlanmış ödeme, durumu belirtilmeden değiştirilirse yeniden yanıt bekler.
    if (col === 'payments' && old && old.status && !content.status) content.status = 'pending';
    const fields = { ...trackedFields(app, col, content, { type, at, old }), deleted: !value };
    // IBAN değişiklik izine girmez, çünkü geçmiş silinemez. Kişi silinince IBAN'ı da silinir.
    const iban = (value && value.iban) || '';
    if (col === 'people' && (iban || (old && old.iban))) fields.iban = iban;
    if (old) {
      batch.update(ref, fields);
      return;
    }
    const { createdBy, createdAt = null, carry, replaced } = value || previous;
    batch.set(ref, {
      ...fields,
      ...(col !== 'people' && { createdAt }),
      ...(createdBy && { createdBy }),
      ...(carry && { carry, replaced })
    });
  }

  // changes: [{ col, id, value, previous }]. value yoksa kayıt silinir.
  // Belge silinmez, işaretlenir: geçmişi kalır ve o sırada çevrimdışı olan bir ortağın yazdığı sahipsiz kalmaz.
  async function write(roomId, changes) {
    const app = await start();
    const at = new Date().toISOString();
    const commits = [];
    for (let i = 0; i < changes.length; i += BATCH_SIZE) {
      const batch = app.sdk.writeBatch(app.db);
      changes.slice(i, i + BATCH_SIZE).forEach(change => addChange(app, batch, roomId, at, change));
      commits.push(batch.commit());
    }
    await Promise.all(commits);
  }

  // Parayı alan üyenin yanıtı. status: 'confirmed' | 'rejected'.
  async function answer(roomId, paymentId, status) {
    const app = await start();
    const old = openedDoc(roomId, 'payments', paymentId);
    const { history, updatedAt, status: next } = trackedFields(app, 'payments', plain(CONTENT.payments({ ...old, status })),
      { type: 'answer', at: new Date().toISOString(), old });
    await app.sdk.updateDoc(app.sdk.doc(app.db, 'groups', roomId, 'payments', paymentId), {
      status: next, deleted: Boolean(old.deleted), history, updatedAt
    });
  }

  const roomRef = ({ sdk, db }, roomId) => sdk.doc(db, 'groups', roomId);

  async function updateRoom(roomId, makeFields) {
    const app = await withTimeout(start());
    await withTimeout(app.sdk.updateDoc(roomRef(app, roomId), makeFields(app)));
  }

  const memberField = ({ name, role, personId }) => ({ name, role: role === 'member' ? 'member' : 'admin', personId });

  // Hesabı olanlar için odayı listeye ekler; name boşsa çıkarır.
  function remember({ sdk, auth, db, uid }, roomId, name) {
    if (auth.currentUser.isAnonymous) return;
    sdk.setDoc(sdk.doc(db, 'users', uid), { rooms: { [roomId]: name || sdk.deleteField() } }, { merge: true })
      .catch(err => console.error('Oda listesi yazılamadı', err));
  }

  async function create(name, nick, data) {
    const app = await withTimeout(start());
    const { sdk, db, uid } = app;
    const ref = sdk.doc(sdk.collection(db, 'groups'));
    await withTimeout(sdk.setDoc(ref, {
      name, invite: newInviteCode(), owner: uid, createdAt: new Date().toISOString(),
      members: { [uid]: memberField({ name: nick, role: 'owner', personId: '' }) }
    }));
    const changes = COLLECTIONS.flatMap(col => data[col].map(value => ({ col, id: value.id, value: { ...value, createdBy: uid } })));
    await withTimeout(write(ref.id, changes));
    remember(app, ref.id, name);
    return ref.id;
  }

  // Üyeyse oda belgesini, değilse ya da oda yoksa null döner.
  async function readRoom(app, roomId) {
    try {
      const snapshot = await withTimeout(app.sdk.getDocFromServer(roomRef(app, roomId)));
      return snapshot.exists() ? snapshot.data() : null;
    } catch (err) {
      if (err.code === 'permission-denied') return null;
      throw err;
    }
  }

  // Zaten üyeyse rolü ve takma adı olduğu gibi kalır.
  async function joinAs(app, roomId, code, { name, personId = '' }) {
    if (await readRoom(app, roomId)) return;
    await withTimeout(app.sdk.updateDoc(roomRef(app, roomId), {
      [`members.${app.uid}`]: memberField({ name, role: 'member', personId }), lastJoin: code
    }));
  }

  async function join(roomId, code, nick) {
    const app = await withTimeout(start());
    await joinAs(app, roomId, code, { name: nick });
    remember(app, roomId, '…'); // Gerçek ad, oda açılınca yazılır.
  }

  async function forget(roomId) {
    remember(await start(), roomId, null);
  }

  async function leave(roomId) {
    await updateRoom(roomId, ({ sdk, uid }) => ({ [`members.${uid}`]: sdk.deleteField() }));
    await forget(roomId);
  }

  // Kayıtlar, izin denetimi oda belgesine baktığı için ondan önce silinir.
  async function remove(roomId) {
    const app = await withTimeout(start());
    const { sdk, db } = app;
    for (const col of ['items', 'periods', ...COLLECTIONS]) {
      const { docs } = await withTimeout(sdk.getDocs(sdk.collection(roomRef(app, roomId), col)));
      for (let i = 0; i < docs.length; i += BATCH_SIZE) {
        const batch = sdk.writeBatch(db);
        docs.slice(i, i + BATCH_SIZE).forEach(d => batch.delete(d.ref));
        await withTimeout(batch.commit());
      }
    }
    await withTimeout(sdk.deleteDoc(roomRef(app, roomId)));
    remember(app, roomId, null);
  }

  // --- ALIŞVERİŞ LİSTESİ ---
  const itemsRef = (app, roomId) => app.sdk.collection(roomRef(app, roomId), 'items');

  async function addItem(roomId, title) {
    const app = await start();
    await app.sdk.setDoc(app.sdk.doc(itemsRef(app, roomId)), {
      title, done: false, doneBy: '', createdBy: app.uid, createdAt: new Date().toISOString()
    });
  }

  async function setItemDone(roomId, id, done) {
    const app = await start();
    await app.sdk.updateDoc(app.sdk.doc(itemsRef(app, roomId), id), { done, doneBy: done ? app.uid : '' });
  }

  async function removeItems(roomId, ids) {
    const app = await start();
    const commits = [];
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = app.sdk.writeBatch(app.db);
      ids.slice(i, i + BATCH_SIZE).forEach(id => batch.delete(app.sdk.doc(itemsRef(app, roomId), id)));
      commits.push(batch.commit());
    }
    await Promise.all(commits);
  }

  const rename = (roomId, name) => updateRoom(roomId, () => ({ name }));
  const renewInvite = (roomId) => updateRoom(roomId, () => ({ invite: newInviteCode() }));
  // unlink: kişi bağlantısı aynı işlemde boşaltılacak üye (kurucu, onun kişisini başkasına verdiğinde).
  const updateMember = (roomId, member, unlink) => updateRoom(roomId, () => ({
    [`members.${member.uid}`]: memberField(member),
    ...(unlink && { [`members.${unlink.uid}`]: memberField({ ...unlink, personId: '' }) })
  }));
  // Davet kodu aynı anda yenilenir, böylece çıkarılan kişi eski bağlantıyla dönemez.
  const kick = (roomId, uid) => updateRoom(roomId, ({ sdk }) => ({ [`members.${uid}`]: sdk.deleteField(), invite: newInviteCode() }));
  // Eski kurucunun üye kaydı zaten 'admin' olduğundan devirden sonra admin kalır.
  const transfer = (roomId, member) => updateRoom(roomId, () => ({
    owner: member.uid, [`members.${member.uid}`]: memberField({ ...member, role: 'admin' })
  }));
  const claim = (roomId, me) => updateRoom(roomId, ({ uid }) => ({
    owner: uid, [`members.${uid}`]: memberField({ ...me, role: 'admin' })
  }));

  const ROLES = ['owner', 'admin', 'member'];

  // Kurucu, admin, ortak sırasıyla. v2.1'den kalan `true` değerli üyenin adı boştur.
  function memberList({ members, owner }) {
    return Object.entries(members)
      .map(([uid, m]) => ({
        uid,
        name: String((m && m.name) || ''),
        role: uid === owner ? 'owner' : m && m.role === 'admin' ? 'admin' : 'member',
        personId: String((m && m.personId) || '')
      }))
      .sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role) || a.name.localeCompare(b.name, 'tr'));
  }

  // rows: { people|expenses|payments: [belge içeriği + id] }.
  // Silinmiş bir kişiye hâlâ bağlı kayıt varsa kişi listede kalır, böylece hiçbir tutar sessizce kaybolmaz.
  function assemble(rows) {
    const [expenses, payments] = [rows.expenses, rows.payments].map(list => list.filter(record => !record.deleted));
    const used = new Set();
    expenses.forEach(e => { (e.payers || []).forEach(p => used.add(p && p.id)); (e.consumerIds || []).forEach(id => used.add(id)); });
    payments.forEach(p => used.add(p.fromId).add(p.toId));
    return { people: rows.people.filter(p => !p.deleted || used.has(p.id)), expenses, payments };
  }

  // Kapatılan dönemin kayıtları sunucudan tek işlemde silinir, ama o sırada çevrimdışı olan bir cihazın belleğinden
  // birer birer düşer. Devir kaydı (replaced: { ids, at }) hangilerinin yerine geçtiğini söyler; onlar hemen gizlenir,
  // yoksa borçlar bir süre iki kez sayılırdı. Kapanıştan sonra yeniden yazılan (yedekten gelen) kayıt gizlenmez.
  function readRows(snapshots) {
    const rows = Object.fromEntries(COLLECTIONS.map(col => [col, snapshots[col].docs.map(d => ({ id: d.id, ...d.data() }))]));
    const carried = rows.expenses.filter(e => e.replaced && e.replaced.at);
    if (carried.length === 0) return rows;
    const closedAt = new Map(carried.flatMap(({ replaced }) => replaced.ids.map(id => [id, replaced.at.toMillis()])));
    const isReplaced = ({ id, updatedAt }) => closedAt.has(id) && updatedAt !== null && !(updatedAt && updatedAt.toMillis() > closedAt.get(id));
    return { ...rows, expenses: rows.expenses.filter(e => !isReplaced(e)), payments: rows.payments.filter(p => !isReplaced(p)) };
  }

  // Geçmiş penceresi ve "siz yokken" özeti için: [{ col, id, name, deleted, carry, updatedAt, history }].
  // updatedAt sunucu saatidir (ms); henüz gönderilmemiş ya da eski kayıtta 0'dır.
  const trailOf = (rows) => COLLECTIONS.flatMap(col => rows[col].map(({ id, name, deleted, carry, updatedAt, history }) => ({
    col, id, name, deleted: Boolean(deleted), carry, updatedAt: updatedAt ? updatedAt.toMillis() : 0, history: history || []
  })));

  // Kapatılmış dönemler, en yenisi üstte: [{ id, name, closedAt, data }].
  async function periods(roomId) {
    const app = await withTimeout(start());
    const { docs } = await withTimeout(app.sdk.getDocs(app.sdk.collection(roomRef(app, roomId), 'periods')));
    return docs.map(d => ({ ...d.data({ serverTimestamps: 'estimate' }), id: d.id }))
      .map(p => ({ ...p, closedAt: p.closedAt.toMillis() }))
      .sort((a, b) => b.closedAt - a.closedAt);
  }

  // Dönemi kapatır. build(data), sunucudan okunan son kayıtlardan { archive, carry } üretir ya da hata fırlatır.
  // Kopyayı yazma, kayıtları silme ve devri ekleme tek işlemdir. Bu sırada biri kayıt değiştirirse baştan okunur;
  // bağlantı koparsa hiçbir şey değişmez ve sonradan kendiliğinden gönderilmez.
  async function closePeriod(roomId, periodId, name, build) {
    const app = await withTimeout(start());
    const { sdk, db, uid } = app;
    const room = roomRef(app, roomId);
    await withTimeout(sdk.waitForPendingWrites(db));
    await withTimeout(sdk.runTransaction(db, async (transaction) => {
      const lists = await Promise.all(COLLECTIONS.map(col => sdk.getDocsFromServer(sdk.collection(room, col))));
      const snapshots = Object.fromEntries(COLLECTIONS.map((col, i) => [col, lists[i]]));
      await Promise.all(['expenses', 'payments'].map(async col => {
        const docs = await Promise.all(snapshots[col].docs.map(d => transaction.get(d.ref)));
        snapshots[col] = { docs: docs.filter(d => d.exists()) };
      }));
      const { archive, carry } = build(assemble(readRows(snapshots)));
      const archived = new Set([...archive.expenses, ...archive.payments].map(record => record.id));
      transaction.set(sdk.doc(room, 'periods', periodId), {
        name, data: plain(archive), closedBy: uid, closedAt: sdk.serverTimestamp()
      });
      [...snapshots.expenses.docs, ...snapshots.payments.docs]
        .filter(d => archived.has(d.id) || d.data().deleted)
        .forEach(d => transaction.delete(d.ref));
      if (carry) {
        const replaced = { ids: [...archived], at: sdk.serverTimestamp() };
        addChange(app, transaction, roomId, new Date().toISOString(), { col: 'expenses', id: carry.id, value: { ...carry, createdBy: uid, replaced } });
      }
    }));
  }

  // Odayı dinler. onChange({ uid, name, invite, hasOwner, members, data, trail, items, status }) her değişiklikte çağrılır.
  // items: alışveriş listesi, ekleniş sırasıyla. Henüz gelmediyse ya da okunamıyorsa null'dır.
  // status: 'live' | 'sending' | 'offline'. Dönen işlev dinlemeyi bırakır.
  function open(groupId, onChange, onError) {
    let closed = false;
    let queued = false;
    let app = null;
    let remembered = null;
    let items = null;
    const docs = {};
    const stops = [];
    opened = { id: groupId, docs };

    const close = () => { closed = true; stops.forEach(stop => stop()); };
    const fail = (error) => { if (!closed) { close(); onError(error); } };

    function emit() {
      queued = false;
      const parts = Object.values(docs);
      if (closed || !docs.group) return;
      const room = docs.group.data();
      // Önbellekteki belge, hesap değişmeden önceki kimlikten kalmış olabilir; o durumda sunucu beklenir.
      if (!room || !(app.uid in room.members)) {
        if (!docs.group.metadata.fromCache) fail(Object.assign(new Error('Oda silinmiş ya da üyelik bitmiş'), { code: 'permission-denied' }));
        return;
      }
      if (parts.length < COLLECTIONS.length + 1) return;
      const status = parts.some(p => p.metadata.fromCache) ? 'offline'
        : parts.some(p => p.metadata.hasPendingWrites) ? 'sending' : 'live';
      if (room.name !== remembered && status === 'live') remember(app, groupId, remembered = room.name);
      const rows = readRows(docs);
      onChange({
        uid: app.uid, name: room.name, invite: room.invite, hasOwner: Boolean(room.owner),
        members: memberList(room), data: assemble(rows), trail: trailOf(rows), items, status
      });
    }

    // Aynı işlemin birden çok koleksiyondaki parçaları tek seferde çizilir.
    function emitSoon() {
      if (!queued) { queued = true; setTimeout(emit); }
    }

    start().then((started) => {
      if (closed) return;
      app = started;
      const { sdk, db } = app;
      const listen = (key, ref) => stops.push(sdk.onSnapshot(ref, { includeMetadataChanges: true }, (snapshot) => {
        docs[key] = snapshot;
        emitSoon();
      }, fail));
      const group = sdk.doc(db, 'groups', groupId);
      listen('group', group);
      COLLECTIONS.forEach(col => listen(col, sdk.collection(group, col)));
      // Liste okunamazsa (ör. yeni kurallar henüz yayımlanmadıysa) oda yine de açılır.
      stops.push(sdk.onSnapshot(itemsRef(app, groupId), ({ docs: found }) => {
        items = found.map(d => ({ ...d.data(), id: d.id })).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        emitSoon();
      }, (err) => {
        console.error('Alışveriş listesi okunamadı', err);
        items = null;
        emitSoon();
      }));
    }).catch(fail);

    return close;
  }

  // --- HESAP ---
  // Hesap isteğe bağlıdır: e-posta ve şifre, cihazdaki anonim kimliğe bağlanır.

  const isAccount = (user) => !user.isAnonymous;

  // { email, verified } ya da hesap yoksa null.
  async function account() {
    const { sdk, auth } = await withTimeout(start());
    const user = auth.currentUser;
    if (!isAccount(user)) return null;
    await sdk.reload(user).catch(() => {});
    return { email: user.email, verified: user.emailVerified };
  }

  // Hesabın odaları: [{ id, name }].
  async function rooms() {
    const { sdk, db, uid } = await withTimeout(start());
    const snapshot = await withTimeout(sdk.getDoc(sdk.doc(db, 'users', uid)));
    return Object.entries((snapshot.exists() && snapshot.data().rooms) || {}).map(([id, name]) => ({ id, name }));
  }

  // Kimlik değişmediği için odalar ve roller aynen kalır.
  async function createAccount(email, password, knownRooms) {
    const app = await withTimeout(start());
    const { sdk, auth } = app;
    await withTimeout(sdk.linkWithCredential(auth.currentUser, sdk.EmailAuthProvider.credential(email, password)));
    await auth.currentUser.getIdToken(true);
    knownRooms.forEach(({ id, name }) => remember(app, id, name));
    sdk.sendEmailVerification(auth.currentUser).catch(err => console.error('Doğrulama e-postası gönderilemedi', err));
  }

  // Var olan hesaba geçer. Cihazdaki odalara önce hesapla (ikinci, geçici bağlantıdan) katılınır, sonra eski kimlik
  // ayrılır: işlem yarıda kalırsa üyelik kaybolmaz, yeniden denenebilir.
  async function signIn(email, password, knownRooms) {
    const app = await withTimeout(start());
    const { sdk, auth, db, uid } = app;
    if (knownRooms.length > 0) {
      const tempApp = sdk.initializeApp(CONFIG, `gecis-${Date.now()}`);
      try {
        const temp = { sdk, ...connect(tempApp, sdk.inMemoryPersistence, {}) };
        temp.uid = (await withTimeout(sdk.signInWithEmailAndPassword(temp.auth, email, password))).user.uid;
        if (temp.uid !== uid) {
          await withTimeout(sdk.waitForPendingWrites(db));
          for (const { id } of knownRooms) {
            const room = await readRoom(app, id);
            if (!room) continue;
            const me = memberList(room).find(m => m.uid === uid);
            await joinAs(temp, id, room.invite, { name: me.name || email.split('@')[0].slice(0, 40), personId: me.personId });
            if (me.role === 'owner') {
              const joined = memberList(await readRoom(temp, id)).find(m => m.uid === temp.uid);
              await transfer(id, joined);
            }
            await updateRoom(id, () => ({ [`members.${uid}`]: sdk.deleteField() }));
            remember(temp, id, room.name);
          }
          await withTimeout(sdk.waitForPendingWrites(temp.db));
        }
      } finally {
        sdk.deleteApp(tempApp).catch(() => {});
      }
    }
    switching = true;
    try {
      await withTimeout(sdk.signInWithEmailAndPassword(auth, email, password));
      start.uid = auth.currentUser.uid;
    } finally {
      switching = false;
    }
    return rooms();
  }

  async function resetPassword(email) {
    const { sdk, auth } = await withTimeout(start());
    await withTimeout(sdk.sendPasswordResetEmail(auth, email));
  }

  // Cihazda kalan oda önbelleğini siler. Ardından sayfa yenilenmelidir.
  async function clearDevice({ sdk, db }) {
    await sdk.terminate(db);
    await sdk.clearIndexedDbPersistence(db).catch(() => {}); // Başka sekme açıksa silinemez.
  }

  async function signOut() {
    const app = await withTimeout(start());
    await withTimeout(app.sdk.waitForPendingWrites(app.db));
    switching = true;
    await app.sdk.signOut(app.auth);
    await clearDevice(app);
  }

  // Başka üyesi olan bir odanın kurucusuysa { code: 'owner', room } hatası verir ve hiçbir şeyi değiştirmez.
  async function deleteAccount(password) {
    const app = await withTimeout(start());
    const { sdk, auth, db, uid } = app;
    const user = auth.currentUser;
    await withTimeout(sdk.reauthenticateWithCredential(user, sdk.EmailAuthProvider.credential(user.email, password)));
    const joined = [];
    for (const { id } of await rooms()) {
      const room = await readRoom(app, id);
      if (!room) continue;
      const alone = Object.keys(room.members).length === 1;
      if (room.owner === uid && !alone) throw Object.assign(new Error('Oda devredilmeli'), { code: 'owner', room: room.name });
      joined.push({ id, alone: room.owner === uid });
    }
    for (const { id, alone } of joined) await (alone ? remove(id) : leave(id));
    await withTimeout(sdk.waitForPendingWrites(db));
    await withTimeout(sdk.deleteDoc(sdk.doc(db, 'users', uid)));
    switching = true;
    await sdk.deleteUser(user);
    await clearDevice(app);
  }

  return {
    create, join, leave, forget, remove, rename, renewInvite, updateMember, kick, transfer, claim, write, answer, open,
    addItem, setItemDone, removeItems,
    periods, closePeriod,
    account, rooms, createAccount, signIn, resetPassword, signOut, deleteAccount
  };
})();
