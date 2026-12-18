const DB_NAME = 'AbsensiSekolahDB';
const DB_VERSION = 1;
const STORE_STUDENTS = 'students';
const STORE_QUEUE = 'queue';

function openAbsensiDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = event => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORE_STUDENTS)) {
        db.createObjectStore(STORE_STUDENTS, { keyPath: 'uid' });
      }

      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        const qStore = db.createObjectStore(STORE_QUEUE, { keyPath: 'local_id' });
        qStore.createIndex('synced', 'synced', { unique: false });
        qStore.createIndex('tanggal_uid_tipe', ['tanggal', 'uid', 'tipe'], { unique: false });
      }
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone_(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * Mengganti cache master siswa/guru agar sinkron dengan sheet Users (termasuk status nonaktif).
 */
async function cacheStudents(users) {
  const db = await openAbsensiDB();
  const tx = db.transaction(STORE_STUDENTS, 'readwrite');
  const store = tx.objectStore(STORE_STUDENTS);

  store.clear();
  const list = Array.isArray(users) ? users : [];
  for (let i = 0; i < list.length; i++) {
    const u = list[i];
    const uid = String(u.uid || '').trim();
    if (!uid) continue;
    store.put({
      uid: uid,
      id_induk: String(u.id_induk || '').trim(),
      nama: String(u.nama || '').trim(),
      role: String(u.role || 'Siswa').trim(),
      kelas: String(u.kelas || '').trim(),
      status: String(u.status || 'Aktif').trim()
    });
  }

  await txDone_(tx);
  db.close();
}

async function getStudent(uid) {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return null;

  const db = await openAbsensiDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_STUDENTS, 'readonly');
    const req = tx.objectStore(STORE_STUDENTS).get(cleanUid);
    req.onsuccess = () => {
      db.close();
      resolve(req.result || null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

/**
 * Menambahkan scan offline ke antrean dengan pencegahan duplikat harian per (tanggal, uid, tipe).
 */
async function enqueueAttendance(record) {
  const db = await openAbsensiDB();
  const cleanUid = String(record.uid || '').trim();
  const tanggal = String(record.tanggal || '').trim();
  const tipe = String(record.tipe || 'Masuk').trim();
  const localId = String(record.local_id || `OFF_${tipe.toUpperCase()}_${tanggal}_${cleanUid}`).trim();

  const existing = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_QUEUE, 'readonly');
    const idx = tx.objectStore(STORE_QUEUE).index('tanggal_uid_tipe');
    const req = idx.getAll([tanggal, cleanUid, tipe]);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });

  if (existing.length > 0) {
    db.close();
    return { queued: false, duplicate: true, local_id: existing[0].local_id };
  }

  const tx = db.transaction(STORE_QUEUE, 'readwrite');
  tx.objectStore(STORE_QUEUE).put({
    local_id: localId,
    timestamp: record.timestamp || new Date().toISOString(),
    tanggal: tanggal,
    jam: String(record.jam || ''),
    uid: cleanUid,
    nama: String(record.nama || ''),
    role: String(record.role || 'Siswa'),
    kelas: String(record.kelas || ''),
    tipe: tipe,
    keterangan: String(record.keterangan || 'Antrean Offline'),
    device_id: String(record.device_id || 'HP_PWA'),
    mode_sumber: String(record.mode_sumber || 'NFC_HP'),
    synced: 0,
    attempts: 0,
    last_error: ''
  });

  await txDone_(tx);
  db.close();
  return { queued: true, duplicate: false, local_id: localId };
}

async function getPendingBatch(limit = 50) {
  const db = await openAbsensiDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_QUEUE, 'readonly');
    const idx = tx.objectStore(STORE_QUEUE).index('synced');
    const req = idx.getAll(0, limit);
    req.onsuccess = () => {
      db.close();
      resolve(req.result || []);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

async function markQueueSynced(localIds) {
  const ids = Array.isArray(localIds) ? localIds : [];
  if (!ids.length) return;

  const db = await openAbsensiDB();
  const tx = db.transaction(STORE_QUEUE, 'readwrite');
  const store = tx.objectStore(STORE_QUEUE);

  for (let i = 0; i < ids.length; i++) {
    const req = store.get(ids[i]);
    req.onsuccess = () => {
      const row = req.result;
      if (row) {
        row.synced = 1;
        row.synced_at = new Date().toISOString();
        row.last_error = '';
        store.put(row);
      }
    };
  }

  await txDone_(tx);
  db.close();
}

async function recordQueueFailure(localIds, errorMsg) {
  const ids = Array.isArray(localIds) ? localIds : [];
  if (!ids.length) return;

  const db = await openAbsensiDB();
  const tx = db.transaction(STORE_QUEUE, 'readwrite');
  const store = tx.objectStore(STORE_QUEUE);

  for (let i = 0; i < ids.length; i++) {
    const req = store.get(ids[i]);
    req.onsuccess = () => {
      const row = req.result;
      if (row) {
        row.attempts = Number(row.attempts || 0) + 1;
        row.last_error = String(errorMsg || 'Sync gagal');
        store.put(row);
      }
    };
  }

  await txDone_(tx);
  db.close();
}

async function pendingCount() {
  const db = await openAbsensiDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_QUEUE, 'readonly');
    const idx = tx.objectStore(STORE_QUEUE).index('synced');
    const req = idx.count(0);
    req.onsuccess = () => {
      db.close();
      resolve(req.result || 0);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}