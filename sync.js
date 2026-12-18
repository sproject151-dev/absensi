let isSyncingBatch = false;

/**
 * Mengirim antrean offline ke endpoint doPost GAS (maks. 50 record per batch).
 * Menggunakan Content-Type text/plain agar kompatibel dengan CORS/redirect Web App GAS.
 */
async function syncPendingBatch(apiUrl, apiToken, deviceId, onComplete) {
  if (!apiUrl) {
    if (typeof onComplete === 'function') onComplete({ ok: false, inserted: 0, skipped: 0, reason: 'NO_API_URL' });
    return;
  }
  if (!navigator.onLine) {
    if (typeof onComplete === 'function') onComplete({ ok: false, inserted: 0, skipped: 0, reason: 'OFFLINE' });
    return;
  }
  if (isSyncingBatch) return;

  isSyncingBatch = true;
  let totalInserted = 0;
  let totalSkipped = 0;

  try {
    while (true) {
      const batch = await getPendingBatch(50);
      if (!batch.length) break;

      const body = {
        action: 'batch_sync',
        token: apiToken || '',
        device_id: deviceId || 'HP_PWA',
        records: batch.map(r => ({
          local_id: r.local_id,
          timestamp: r.timestamp,
          tanggal: r.tanggal,
          jam: r.jam,
          uid: r.uid,
          nama: r.nama,
          role: r.role,
          kelas: r.kelas,
          tipe: r.tipe,
          keterangan: r.keterangan,
          device_id: r.device_id || deviceId || 'HP_PWA',
          mode_sumber: r.mode_sumber || 'NFC_HP'
        }))
      };

      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body)
      });

      if (!res.ok) {
        const errMsg = `HTTP ${res.status}`;
        await recordQueueFailure(batch.map(b => b.local_id), errMsg);
        if (typeof onComplete === 'function') {
          onComplete({ ok: false, inserted: totalInserted, skipped: totalSkipped, error: errMsg });
        }
        return;
      }

      const data = await res.json();
      if (!data || data.status !== 'ok') {
        const errMsg = (data && data.message) || 'Respons sync tidak valid';
        await recordQueueFailure(batch.map(b => b.local_id), errMsg);
        if (typeof onComplete === 'function') {
          onComplete({ ok: false, inserted: totalInserted, skipped: totalSkipped, error: errMsg });
        }
        return;
      }

      const accepted = Array.isArray(data.accepted_ids) ? data.accepted_ids : [];
      const skipped = Array.isArray(data.skipped_ids) ? data.skipped_ids : [];
      const doneIds = [...accepted, ...skipped];

      if (doneIds.length > 0) {
        await markQueueSynced(doneIds);
      }

      totalInserted += Number(data.inserted || accepted.length || 0);
      totalSkipped += Number(data.skipped || skipped.length || 0);

      // Cegah loop tak berujung jika server tidak mengembalikan ID yang diproses
      if (doneIds.length === 0) break;
    }

    if (typeof onComplete === 'function') {
      onComplete({ ok: true, inserted: totalInserted, skipped: totalSkipped });
    }
  } catch (err) {
    const batch = await getPendingBatch(50).catch(() => []);
    if (batch.length) {
      await recordQueueFailure(batch.map(b => b.local_id), err.message);
    }
    if (typeof onComplete === 'function') {
      onComplete({ ok: false, inserted: totalInserted, skipped: totalSkipped, error: err.message });
    }
  } finally {
    isSyncingBatch = false;
  }
}

function registerServiceWorkerAndSync(apiUrl, apiToken, deviceId, onSynced) {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', async () => {
      try {
        const reg = await navigator.serviceWorker.register('./sw.js');
        if ('sync' in reg && navigator.onLine) {
          reg.sync.register('sync-attendance-queue').catch(() => {});
        }
      } catch (err) {
        console.warn('SW register gagal:', err);
      }
    });

    navigator.serviceWorker.addEventListener('message', event => {
      if (event.data && event.data.type === 'TRIGGER_SYNC') {
        syncPendingBatch(apiUrl, apiToken, deviceId, onSynced);
      }
    });
  }
}