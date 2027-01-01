// =====================================================================
// GOODIE MEDHUB V2 — QA harness bulk seeder (development only)
//
// Writes the synthetic fixtures straight into the same IndexedDB store
// the production offline gateway uses (HospitalOfflineDB v3 /
// offline_records, keyPath id), in ONE transaction, so screenshots don't
// wait for the record-by-record network-pull path (which is the real
// production behaviour and deliberately untouched).
// =====================================================================

const DB_NAME = 'HospitalOfflineDB'
const DB_VERSION = 3
const STORE_NAME = 'offline_records'
const HOSPITAL = 'hosp-qa-0001'

export function openQaDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = (event) => {
      const db = event.target.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' })
        store.createIndex('table_name', 'table_name', { unique: false })
        store.createIndex('hospital_id', 'hospital_id', { unique: false })
        store.createIndex('synced', '_synced', { unique: false })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function seedFromMock(fixtures) {
  const db = await openQaDb()
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    store.clear()
    for (const [tableName, rows] of Object.entries(fixtures)) {
      for (const row of rows) {
        store.put({
          ...row,
          table_name: tableName,
          hospital_id: row.hospital_id || HOSPITAL,
          _synced: true,
          _deleted: false,
          _syncError: false,
          _syncErrorMessage: null,
          _syncErrorKind: null,
        })
      }
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}
