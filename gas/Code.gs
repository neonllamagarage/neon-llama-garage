/**
 * NEON LLAMA GARAGE — GOOGLE SHEETS & DRIVE SSoT (Apps Script)
 * Spreadsheet ID: 17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ
 * Sheet Tab: "Drops" (1 row per SKU ID, e.g. 2611-001)
 * Drive Folder per ID: "(Card or Full) - ID - Theme - Car"
 *
 * Deploy as Web App:
 *   Execute as: Me
 *   Who has access: Anyone
 */

const NLG_SPREADSHEET_ID = '17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ';
const NLG_DROPS_TAB = 'Drops';
const NLG_ROOT_FOLDER_NAME = 'Neon Llama Garage - Drops SSoT';

const NLG_HEADERS = [
  'ID',
  'Mode',
  'Status',
  'Theme',
  'Casting',
  'Color',
  'Wheels',
  'Reg_Qty',
  'Chase_Qty',
  'Cost_Car',
  'Cost_Wheels',
  'Cost_Overhead',
  'Price_Base_Card',
  'Price_Premium_Card',
  'Price_Packaged',
  'Creative_Vibe',
  'Print_Surface_Config',
  'Drive_Folder_URL',
  'Drive_Folder_ID',
  'Hero_Shot_URL',
  'Card_Layout_JSON',
  'eBay_Card_Item_ID',
  'eBay_Car_Item_ID',
  'Completed_Steps_JSON',
  'Unit_Progress_JSON',
  'Social_Copy_JSON',
  'Updated_At'
];

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'list';
  try {
    if (action === 'list') return jsonOut({ success: true, drops: listAllDrops_() });
    if (action === 'nextId') return jsonOut({ success: true, nextId: computeNextSku_() });
    if (action === 'assets') return jsonOut({ success: true, assets: listDropAssets_(e.parameter.id) });
    return jsonOut({ success: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonOut({ success: false, error: err.message });
  }
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const action = body.action || 'upsert';
    if (action === 'upsert') {
      const saved = upsertDrop_(body.drop || {});
      return jsonOut({ success: true, drop: saved });
    }
    if (action === 'delete') {
      const removed = deleteDrop_(body.id, Boolean(body.trashFolder));
      return jsonOut({ success: true, removed });
    }
    if (action === 'uploadAsset') {
      const asset = uploadDropAsset_(body);
      return jsonOut({ success: true, asset });
    }
    if (action === 'list') {
      return jsonOut({ success: true, drops: listAllDrops_() });
    }
    return jsonOut({ success: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonOut({ success: false, error: err.message });
  }
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getDropsSheet_() {
  const ss = SpreadsheetApp.openById(NLG_SPREADSHEET_ID);
  let sh = ss.getSheetByName(NLG_DROPS_TAB);
  if (!sh) sh = ss.insertSheet(NLG_DROPS_TAB);
  if (sh.getLastRow() === 0) {
    sh.appendRow(NLG_HEADERS);
    sh.setFrozenRows(1);
  } else {
    // Ensure all expected columns exist without erasing existing data
    const existing = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0];
    NLG_HEADERS.forEach(h => {
      if (existing.indexOf(h) === -1) {
        sh.getRange(1, existing.length + 1).setValue(h);
        existing.push(h);
      }
    });
  }
  return sh;
}

function getOrCreateRootFolder_() {
  const it = DriveApp.getFoldersByName(NLG_ROOT_FOLDER_NAME);
  if (it.hasNext()) return it.next();
  return DriveApp.createFolder(NLG_ROOT_FOLDER_NAME);
}

function ensureDropFolder_(drop) {
  if (drop.Drive_Folder_ID) {
    try {
      const f = DriveApp.getFolderById(drop.Drive_Folder_ID);
      if (f && !f.isTrashed()) return f;
    } catch (_) {}
  }
  const root = getOrCreateRootFolder_();
  const prefix = String(drop.Mode || '').toLowerCase().includes('pkg') || String(drop.Mode || '').toLowerCase().includes('package')
    ? 'Card'
    : 'Full';
  const folderName = `${prefix} - ${drop.ID} - ${drop.Theme || 'Custom'} - ${drop.Casting || 'Diecast'}`
    .replace(/[\\/:*?"<>|]/g, '')
    .trim();
  const it = root.getFoldersByName(folderName);
  const folder = it.hasNext() ? it.next() : root.createFolder(folderName);
  folder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return folder;
}

function computeNextSku_() {
  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const prefix = yy + mm + '-';
  const drops = listAllDrops_();
  let maxN = 0;
  drops.forEach(d => {
    const id = String(d.ID || '');
    if (id.indexOf(prefix) === 0) {
      const n = parseInt(id.slice(prefix.length), 10);
      if (!isNaN(n) && n > maxN) maxN = n;
    }
  });
  return prefix + String(maxN + 1).padStart(3, '0');
}

function listAllDrops_() {
  const sh = getDropsSheet_();
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  const lastCol = sh.getLastColumn();
  const values = sh.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = values[0];
  const out = [];
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    if (!row[0]) continue;
    const obj = {};
    headers.forEach((h, c) => { obj[h] = row[c]; });
    out.push(obj);
  }
  return out;
}

function upsertDrop_(drop) {
  const sh = getDropsSheet_();
  const lastCol = sh.getLastColumn();
  const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  if (!drop.ID) drop.ID = computeNextSku_();

  const folder = ensureDropFolder_(drop);
  drop.Drive_Folder_ID = folder.getId();
  drop.Drive_Folder_URL = folder.getUrl();
  drop.Updated_At = new Date().toISOString();

  const lastRow = sh.getLastRow();
  let targetRow = -1;
  if (lastRow >= 2) {
    const ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === String(drop.ID)) {
        targetRow = i + 2;
        break;
      }
    }
  }

  if (targetRow === -1) {
    const newRow = headers.map(h => drop[h] !== undefined ? drop[h] : '');
    sh.appendRow(newRow);
  } else {
    const existingRow = sh.getRange(targetRow, 1, 1, lastCol).getValues()[0];
    const mergedRow = headers.map((h, i) => (drop[h] !== undefined ? drop[h] : existingRow[i]));
    sh.getRange(targetRow, 1, 1, lastCol).setValues([mergedRow]);
  }
  return drop;
}

function deleteDrop_(id, trashFolder) {
  if (!id) return false;
  const sh = getDropsSheet_();
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return false;
  const lastCol = sh.getLastColumn();
  const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  const folderIdCol = headers.indexOf('Drive_Folder_ID');
  const ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(id)) {
      if (trashFolder && folderIdCol >= 0) {
        const fid = sh.getRange(i + 2, folderIdCol + 1).getValue();
        if (fid) { try { DriveApp.getFolderById(String(fid)).setTrashed(true); } catch (_) {} }
      }
      sh.deleteRow(i + 2);
      return true;
    }
  }
  return false;
}

function uploadDropAsset_(body) {
  const id = String(body.id || '').trim();
  const tag = String(body.tag || 'ASSET').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  const dataUrl = String(body.dataUrl || '');
  if (!id || !dataUrl.startsWith('data:')) throw new Error('id and base64 dataUrl required');

  const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) throw new Error('Invalid dataUrl');
  const mime = m[1];
  const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
  const bytes = Utilities.base64Decode(m[2]);
  const fileName = `${tag}.${ext}`;

  const drops = listAllDrops_();
  const drop = drops.find(d => String(d.ID) === id) || { ID: id, Mode: body.mode || 'Package Only', Theme: body.theme || '', Casting: body.casting || '' };
  const folder = ensureDropFolder_(drop);

  // Replace any existing file with the same tag prefix so there are no stale duplicates
  const existing = folder.getFiles();
  while (existing.hasNext()) {
    const f = existing.next();
    if (f.getName().indexOf(tag + '.') === 0) f.setTrashed(true);
  }

  const blob = Utilities.newBlob(bytes, mime, fileName);
  const created = folder.createFile(blob);
  created.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  const directUrl = `https://lh3.googleusercontent.com/d/${created.getId()}=w2000`;

  if (tag === 'HERO_SHOT') {
    drop.Hero_Shot_URL = directUrl;
    upsertDrop_(drop);
  }
  return { tag, fileName, fileId: created.getId(), url: directUrl, folderUrl: folder.getUrl() };
}

function listDropAssets_(id) {
  const drops = listAllDrops_();
  const drop = drops.find(d => String(d.ID) === String(id));
  if (!drop || !drop.Drive_Folder_ID) return [];
  const folder = DriveApp.getFolderById(String(drop.Drive_Folder_ID));
  const files = folder.getFiles();
  const out = [];
  while (files.hasNext()) {
    const f = files.next();
    if (f.isTrashed()) continue;
    const name = f.getName();
    const tag = name.replace(/\.[^.]+$/, '');
    out.push({
      tag,
      fileName: name,
      fileId: f.getId(),
      url: `https://lh3.googleusercontent.com/d/${f.getId()}=w2000`
    });
  }
  return out;
}
