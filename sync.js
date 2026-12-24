// Ortak grup eşitlemesi (Firebase Firestore). Ekrana dokunmaz; arayüz index.html içindedir.
//
// Yapı:  groups/{grup}                       ad, davet kodu, üyeler
//        groups/{grup}/people|expenses|payments/{kayıt}
// Her kayıt ayrı belgedir: iki kişi aynı anda giriş yapınca birbirini ezmez.
// Erişim kuralları firestore.rules dosyasındadır.
//
// vendor/firebase.js, firebase 13.x paketinden esbuild ile (--format=iife --global-name=firebaseSdk) üretilir ve
// yalnızca aşağıda `sdk.` ile kullanılan işlevleri içerir. Grup kullanmayanlarda hiç çalıştırılmaz.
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

  function loadSdk() {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/firebase.js';
      script.onload = () => resolve(window.firebaseSdk);
      script.onerror = () => { script.remove(); reject(new Error('firebase.js yüklenemedi')); };
      document.head.append(script);
    });
  }

  // Bağlantıyı ilk ihtiyaçta kurar. Başarısız olursa sonraki çağrı yeniden dener.
  function start() {
    if (!started) {
      started = (async () => {
        const sdk = window.firebaseSdk || await loadSdk();
        if (!start.app) {
          const app = sdk.initializeApp(CONFIG);
          const auth = sdk.initializeAuth(app, { persistence: [sdk.indexedDBLocalPersistence, sdk.browserLocalPersistence] });
          const db = sdk.initializeFirestore(app, {
            localCache: sdk.persistentLocalCache({ tabManager: sdk.persistentMultipleTabManager() })
          });
          const emulator = window.BORCPAY_EMULATOR; // Yalnızca yerel testlerde tanımlanır.
          if (emulator) {
            sdk.connectAuthEmulator(auth, `http://127.0.0.1:${emulator.auth}`, { disableWarnings: true });
            sdk.connectFirestoreEmulator(db, '127.0.0.1', emulator.firestore);
          }
          start.app = { sdk, auth, db };
        }
        const { auth, db } = start.app;
        await auth.authStateReady();
        if (!auth.currentUser) await sdk.signInAnonymously(auth);
        return { sdk, db, uid: auth.currentUser.uid };
      })();
      started.catch(() => { started = null; });
    }
    return started;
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

  // changes: [{ col, id, value }]. value yoksa kayıt silinir.
  // Kişi belgesi silinmez, işaretlenir: o sırada çevrimdışı olan bir ortak bu kişiye harcama yazmış olabilir.
  async function write(groupId, changes) {
    const { sdk, db } = await start();
    const commits = [];
    for (let i = 0; i < changes.length; i += BATCH_SIZE) {
      const batch = sdk.writeBatch(db);
      changes.slice(i, i + BATCH_SIZE).forEach(({ col, id, value, previous }) => {
        const ref = sdk.doc(db, 'groups', groupId, col, id);
        if (col === 'people') batch.set(ref, { name: (value || previous).name, deleted: !value });
        else if (value) batch.set(ref, toDoc(value));
        else batch.delete(ref);
      });
      commits.push(batch.commit());
    }
    await Promise.all(commits);
  }

  async function create(name, data) {
    const { sdk, db, uid } = await withTimeout(start());
    const ref = sdk.doc(sdk.collection(db, 'groups'));
    await withTimeout(sdk.setDoc(ref, {
      name, invite: newInviteCode(), members: { [uid]: true }, createdAt: new Date().toISOString()
    }));
    const changes = COLLECTIONS.flatMap(col => data[col].map(value => ({ col, id: value.id, value })));
    await withTimeout(write(ref.id, changes));
    return ref.id;
  }

  async function join(groupId, code) {
    const { sdk, db, uid } = await withTimeout(start());
    await withTimeout(sdk.updateDoc(sdk.doc(db, 'groups', groupId), { [`members.${uid}`]: true, lastJoin: code }));
  }

  async function leave(groupId) {
    const { sdk, db, uid } = await withTimeout(start());
    await withTimeout(sdk.updateDoc(sdk.doc(db, 'groups', groupId), { [`members.${uid}`]: sdk.deleteField() }));
  }

  async function renewInvite(groupId) {
    const { sdk, db } = await withTimeout(start());
    await withTimeout(sdk.updateDoc(sdk.doc(db, 'groups', groupId), { invite: newInviteCode() }));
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

  // Grubu dinler. onChange({ name, invite, memberCount, data, status }) her değişiklikte çağrılır.
  // status: 'live' | 'sending' | 'offline'. Dönen işlev dinlemeyi bırakır.
  function open(groupId, onChange, onError) {
    let closed = false;
    let queued = false;
    const docs = {};
    const stops = [];

    const close = () => { closed = true; stops.forEach(stop => stop()); };
    const fail = (error) => { if (!closed) { close(); onError(error); } };

    function emit() {
      queued = false;
      const parts = Object.values(docs);
      if (closed || parts.length < COLLECTIONS.length + 1 || !docs.group.exists()) return;
      const { name, invite, members } = docs.group.data();
      const status = parts.some(p => p.metadata.fromCache) ? 'offline'
        : parts.some(p => p.metadata.hasPendingWrites) ? 'sending' : 'live';
      onChange({ name, invite, memberCount: Object.keys(members).length, data: assemble(docs), status });
    }

    start().then(({ sdk, db }) => {
      if (closed) return;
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

  return { create, join, leave, renewInvite, write, open };
})();
