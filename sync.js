// Ortak oda eşitlemesi ve hesap (Firebase). Ekrana dokunmaz; arayüz index.html içindedir.
//
// Yapı:  groups/{oda}                        ad, davet kodu, kurucu (owner), üyeler
//        groups/{oda}/people|expenses|payments/{kayıt}
//        users/{kullanıcı}                   hesabı olanların oda listesi
// Her kayıt ayrı belgedir: iki kişi aynı anda giriş yapınca birbirini ezmez.
// Üye kaydı: { name, role: 'admin' | 'member', personId }. Yetkileri firestore.rules uygular.
//
// vendor/firebase.js, firebase 13.x paketinden esbuild ile (--format=iife --global-name=firebaseSdk) üretilir ve
// yalnızca aşağıda `sdk.` ile kullanılan işlevleri içerir. Oda ve hesap kullanmayanlarda hiç çalıştırılmaz.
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
  const COLLECTIONS = ['people', 'expenses', 'payments'];
  const BATCH_SIZE = 100;
  const TIMEOUT_MS = 20000;

  let started = null;
  let switching = false; // Bu sekme hesap değiştiriyor.

  function loadSdk() {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/firebase.js';
      script.onload = () => resolve(window.firebaseSdk);
      script.onerror = () => { script.remove(); reject(new Error('firebase.js yüklenemedi')); };
      document.head.append(script);
    });
  }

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
        const sdk = start.sdk = window.firebaseSdk || await loadSdk();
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

  function toDoc(record) {
    const { id, ...data } = record;
    return JSON.parse(JSON.stringify(data));
  }

  const personDoc = ({ name, createdBy }, deleted) => ({ name, deleted, ...(createdBy && { createdBy }) });

  // changes: [{ col, id, value, previous }]. value yoksa kayıt silinir.
  // Kişi belgesi silinmez, işaretlenir: o sırada çevrimdışı olan bir ortak bu kişiye harcama yazmış olabilir.
  async function write(groupId, changes) {
    const { sdk, db } = await start();
    const commits = [];
    for (let i = 0; i < changes.length; i += BATCH_SIZE) {
      const batch = sdk.writeBatch(db);
      changes.slice(i, i + BATCH_SIZE).forEach(({ col, id, value, previous }) => {
        const ref = sdk.doc(db, 'groups', groupId, col, id);
        if (col === 'people') batch.set(ref, personDoc(value || previous, !value));
        else if (value) batch.set(ref, toDoc(value));
        else batch.delete(ref);
      });
      commits.push(batch.commit());
    }
    await Promise.all(commits);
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
    for (const col of COLLECTIONS) {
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

  const rename = (roomId, name) => updateRoom(roomId, () => ({ name }));
  const renewInvite = (roomId) => updateRoom(roomId, () => ({ invite: newInviteCode() }));
  const updateMember = (roomId, member) => updateRoom(roomId, () => ({ [`members.${member.uid}`]: memberField(member) }));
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

  // Silinmiş bir kişiye hâlâ bağlı kayıt varsa kişi listede kalır, böylece hiçbir tutar sessizce kaybolmaz.
  function assemble(docs) {
    const rows = (col) => docs[col].docs.map(d => ({ id: d.id, ...d.data() }));
    const expenses = rows('expenses');
    const payments = rows('payments');
    const used = new Set();
    expenses.forEach(e => { (e.payers || []).forEach(p => used.add(p && p.id)); (e.consumerIds || []).forEach(id => used.add(id)); });
    payments.forEach(p => used.add(p.fromId).add(p.toId));
    return { people: rows('people').filter(p => !p.deleted || used.has(p.id)), expenses, payments };
  }

  // Odayı dinler. onChange({ uid, name, invite, hasOwner, members, data, status }) her değişiklikte çağrılır.
  // status: 'live' | 'sending' | 'offline'. Dönen işlev dinlemeyi bırakır.
  function open(groupId, onChange, onError) {
    let closed = false;
    let queued = false;
    let app = null;
    let remembered = null;
    const docs = {};
    const stops = [];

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
      onChange({
        uid: app.uid, name: room.name, invite: room.invite, hasOwner: Boolean(room.owner),
        members: memberList(room), data: assemble(docs), status
      });
    }

    start().then((started) => {
      if (closed) return;
      app = started;
      const { sdk, db } = app;
      const listen = (key, ref) => stops.push(sdk.onSnapshot(ref, { includeMetadataChanges: true }, (snapshot) => {
        docs[key] = snapshot;
        // Aynı işlemin birden çok koleksiyondaki parçaları tek seferde çizilir.
        if (!queued) { queued = true; setTimeout(emit); }
      }, fail));
      const group = sdk.doc(db, 'groups', groupId);
      listen('group', group);
      COLLECTIONS.forEach(col => listen(col, sdk.collection(group, col)));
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
    create, join, leave, forget, remove, rename, renewInvite, updateMember, kick, transfer, claim, write, open,
    account, rooms, createAccount, signIn, resetPassword, signOut, deleteAccount
  };
})();
