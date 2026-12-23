
import { useCallback, useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import './App.css';

// --------------------
// DEFAULT DATA
// --------------------

const EMPTY = {
  entries: [],
  outs: [],
  categories: [],
  products: [],
  suppliers: [],
  units: ['PCS', 'Pair', 'Set', 'Box', 'Dozen'],
};

const arr = (value) => Array.isArray(value) ? value : [];
const num = (value) => Number(value) || 0;
const MAX_BULK_FILE_BYTES = 2 * 1024 * 1024;

const makeId = () =>
  globalThis.crypto?.randomUUID?.() ||
  `${Date.now()}-${Math.random()}`;

const localDateKey = (value) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const today = () => localDateKey(new Date());
const shiftMonthKey = (monthKey, amount) => {
  const date = new Date(`${monthKey}-01T00:00:00`);
  date.setMonth(date.getMonth() + amount);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};

const formatDate = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleString('en-IN');
};

const money = (value) =>
  `₹${num(value).toLocaleString('en-IN', {
    maximumFractionDigits: 2,
  })}`;

const importHeader = (value) =>
  String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

const importNumber = (value) => {
  if (typeof value === 'number') return value;
  const cleaned = String(value ?? '').replace(/[₹,\s]/g, '').trim();
  if (!cleaned) return NaN;
  return Number(cleaned);
};

function addUniqueNames(existing, incoming) {
  const seen = new Set(existing.map((item) => String(item).toLowerCase()));
  return [...existing, ...incoming.filter((item) => {
    const key = String(item).toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  })];
}

function entityKey(item) {
  return item?.id !== undefined && item?.id !== null
    ? `id:${String(item.id)}`
    : `value:${JSON.stringify(item)}`;
}

function diffEntities(before, after) {
  const beforeByKey = new Map(before.map((item) => [entityKey(item), item]));
  const afterByKey = new Map(after.map((item) => [entityKey(item), item]));

  return {
    upsert: after.filter((item) => {
      const previous = beforeByKey.get(entityKey(item));
      return !previous || JSON.stringify(previous) !== JSON.stringify(item);
    }),
    remove: before
      .filter((item) => !afterByKey.has(entityKey(item)))
      .map((item) => item?.id !== undefined && item?.id !== null
        ? { id: String(item.id) }
        : { value: item }),
  };
}

function diffNames(before, after) {
  const beforeKeys = new Set(before.map((item) => String(item).toLowerCase()));
  const afterKeys = new Set(after.map((item) => String(item).toLowerCase()));
  return {
    add: after.filter((item) => !beforeKeys.has(String(item).toLowerCase())),
    remove: before.filter((item) => !afterKeys.has(String(item).toLowerCase())),
  };
}

// Legacy products were saved as strings.
// This also supports newer product objects.
function normalizeProduct(product) {
  if (typeof product === 'string') {
    return {
      id: product,
      name: product,
      category: '',
      price: 0,
      supplier: '',
      unit: '',
      pcsPerBox: 0,
      openBoxAllowed: false,
      minBoxes: 0,
    };
  }

  return {
    id: product?.id || product?.name || makeId(),
    name: product?.name || '',
    category: product?.category || '',
    price: num(product?.price),
    supplier: product?.supplier || '',
    unit: product?.unit || '',
    pcsPerBox: Math.max(0, num(product?.pcsPerBox)),
    openBoxAllowed: Boolean(product?.openBoxAllowed),
    minBoxes: Math.max(0, num(product?.minBoxes)),
  };
}

function normalizeData(raw = {}) {
  return {
    entries: arr(raw.entries),
    outs: arr(raw.outs),
    categories: arr(raw.categories),
    products: arr(raw.products).map(normalizeProduct),
    suppliers: arr(raw.suppliers),
    units: arr(raw.units).length
      ? arr(raw.units)
      : EMPTY.units,
  };
}

function calculateHistoricalOutPcs(entries, outs) {
  const lots = new Map();
  entries.forEach((entry) => {
    const pcsPerBox = Math.max(1, num(entry.pcs) || 1);
    const key = [entry.product || 'Unknown', entry.supplier || '', entry.category || '', pcsPerBox].join('::');
    const lot = lots.get(key) || { key, product: entry.product || 'Unknown', supplier: entry.supplier || '', category: entry.category || '', pcsPerBox, remainingPcs: 0 };
    lot.remainingPcs += num(entry.boxes) * pcsPerBox + num(entry.partialPcs);
    lots.set(key, lot);
  });

  const result = new Map();
  [...lots.values()].forEach((lot) => { lot.remainingPcs = Math.max(0, lot.remainingPcs); });
  for (const out of outs) {
    const matching = [...lots.values()].filter((lot) => lot.product === out.product && (!out.supplier || lot.supplier === out.supplier) && (!out.category || lot.category === out.category) && (out.mode !== 'open-box' || !out.stockKey || lot.key === out.stockKey)).sort((a, b) => a.key.localeCompare(b.key));
    let pcs = 0;
    if (out.mode === 'open-box') {
      let remaining = num(out.quantityPcs ?? out.boxes);
      for (const lot of matching) {
        const used = Math.min(lot.remainingPcs, remaining);
        lot.remainingPcs -= used;
        pcs += used;
        remaining -= used;
        if (remaining <= 0) break;
      }
      if (!matching.length) pcs = num(out.quantityPcs ?? out.boxes);
    } else {
      let remaining = num(out.boxes);
      for (const lot of matching) {
        const wholeBoxes = Math.floor(lot.remainingPcs / lot.pcsPerBox);
        const usedBoxes = Math.min(wholeBoxes, remaining);
        const usedPcs = usedBoxes * lot.pcsPerBox;
        lot.remainingPcs -= usedPcs;
        pcs += usedPcs;
        remaining -= usedBoxes;
        if (remaining <= 0) break;
      }
      if (!matching.length && Number.isFinite(Number(out.quantityPcs))) pcs = num(out.quantityPcs);
    }
    result.set(out.id, pcs);
  }
  return result;
}

// --------------------
// MAIN APP
// --------------------

export default function App() {
  const [token, setToken] = useState(
    () => sessionStorage.getItem('shiv_token') || ''
  );
  const [userRole, setUserRole] = useState(
    () => sessionStorage.getItem('shiv_role') || 'owner'
  );
  const isStaff = userRole === 'staff';
  const [auditCounts, setAuditCounts] = useState({});
  const [auditSearch, setAuditSearch] = useState('');

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  const [notice, setNotice] = useState('');
  const [bulkImportIssues, setBulkImportIssues] = useState([]);
  const [bulkImportSummary, setBulkImportSummary] = useState('');
  const [bulkImportZeroQty, setBulkImportZeroQty] = useState([]);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupNotice, setBackupNotice] = useState('');
  const [undoRestoreAvailable, setUndoRestoreAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);

  const [data, setData] = useState(EMPTY);
  const [page, setPage] = useState('dashboard');
  const [operationTab, setOperationTab] = useState('in');
  const [inventoryTab, setInventoryTab] = useState('stock');

  const [search, setSearch] = useState('');
  const [historySearch, setHistorySearch] = useState('');
  const [historyFromDate, setHistoryFromDate] = useState('');
  const [historyToDate, setHistoryToDate] = useState('');
  const [historyTab, setHistoryTab] = useState('in');
  const [historyQuickRange, setHistoryQuickRange] = useState('all');
  const [historyLimit, setHistoryLimit] = useState(20);
  const [expandedHistoryId, setExpandedHistoryId] = useState(null);
  const [masterSearch, setMasterSearch] = useState('');
  const [masterCategory, setMasterCategory] = useState('all');
  const [summaryFilter, setSummaryFilter] = useState('all');
  const [expandedSummaryId, setExpandedSummaryId] = useState(null);
  const [pendingBulkImport, setPendingBulkImport] = useState(null);
  const [reportFromDate, setReportFromDate] = useState('');
  const [reportToDate, setReportToDate] = useState('');
  const [lastBackupAt, setLastBackupAt] = useState(() => {
    try { return localStorage.getItem('shiv_last_backup') || ''; } catch { return ''; }
  });

  const [categoryFilter, setCategoryFilter] = useState('all');
  const [supplierFilter, setSupplierFilter] = useState('all');

  const [sortBy, setSortBy] = useState('name-asc');

  const [master, setMaster] = useState({
    categories: '',
    suppliers: '',
    units: '',
  });
  const [quickAdd, setQuickAdd] = useState({
  type: '',
  value: '',
  });
  const [showProductList, setShowProductList] = useState(false);
  const [showMasterLists, setShowMasterLists] = useState({
  categories: false,
  suppliers: false,
  units: false,
  });
  const [productDraft, setProductDraft] = useState({
    name: '',
    category: '',
    price: '',
    newCategory: '',
    openBoxAllowed: false,
  });

  const [form, setForm] = useState({
    product: '',
    category: '',
    supplier: '',
    unit: 'PCS',
    boxes: '',
    pcs: '1',
    price: '',
    note: '',
    openBoxAllowed: false,
    partialPcs: '',
  });

  
const [out, setOut] = useState({
  product: '',
  supplier: '',
  staffName: '',
  boxes: '',
  note: '',
  mode: 'boxes',
  stockKey: '',
});

  // PDF/report controls
  const [pdfCategory, setPdfCategory] = useState('all');
  const [pdfSupplier, setPdfSupplier] = useState('all');
  const [showParty, setShowParty] = useState(true);
  const [showPrice, setShowPrice] = useState(true);
  const [pdfOnlyAvailable, setPdfOnlyAvailable] = useState(false);
  const [reportMonth, setReportMonth] = useState(today().slice(0, 7));
  const [lookbackMonths, setLookbackMonths] = useState(3);
  const [targetMonths, setTargetMonths] = useState(3);
  const [minimumMonths, setMinimumMonths] = useState(1);
  const [showOpenBoxList, setShowOpenBoxList] = useState(true);
  const [editingStockIn, setEditingStockIn] = useState(null);
  const [editingStockOut, setEditingStockOut] = useState(null);

  // --------------------
  // API
  // --------------------

  const headers = useCallback(() => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  }), [token]);

  const logout = useCallback(() => {
    sessionStorage.removeItem('shiv_token');
    sessionStorage.removeItem('shiv_role');
    setUserRole('owner');
    setToken('');
    setData(EMPTY);
    setNotice('Logout ho gaya');
  }, []);

  const load = useCallback(async (activeToken) => {
    if (!activeToken) return;

    setLoading(true);

    try {
      const response = await fetch('/api/data', {
        headers: {
          Authorization: `Bearer ${activeToken}`,
        },
      });

      if (response.status === 401) {
        sessionStorage.removeItem('shiv_token');
        setToken('');
        setData(EMPTY);
        throw new Error('Session expire ho gaya. Dobara login karein.');
      }

      if (!response.ok) {
        throw new Error('Data load nahi hua');
      }

      const result = await response.json();
      setData(normalizeData(result));
    } catch (error) {
      setNotice(error.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (token) {
      load(token);
    } else {
      setData(EMPTY);
    }
  }, [token, load]);

  useEffect(() => {
    if (!token || page !== 'backup') return undefined;
    let cancelled = false;

    fetch('/api/data/restore/undo-available', {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((response) => response.json())
      .then((result) => {
        if (!cancelled) setUndoRestoreAvailable(Boolean(result.available));
      })
      .catch(() => {
        if (!cancelled) setUndoRestoreAvailable(false);
      });

    return () => { cancelled = true; };
  }, [token, page]);

  async function login(event) {
    event.preventDefault();
    setBusy(true);
    setNotice('');

    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: username.trim(),
          password,
        }),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok || !result.token) {
        throw new Error(result.error || 'Login details galat hain');
      }

      // Help Chrome / Android Password Manager reliably offer Save & Autofill
      try {
        if (window.PasswordCredential && navigator.credentials?.store) {
          const cred = new window.PasswordCredential({
            id: username.trim(),
            password,
            name: username.trim(),
          });
          await navigator.credentials.store(cred);
        }
      } catch {
        // Ignore if browser does not support or blocks Credential Management API
      }

      const nextRole = result.role === 'staff' ? 'staff' : 'owner';
      sessionStorage.setItem('shiv_token', result.token);
      sessionStorage.setItem('shiv_role', nextRole);
      setUserRole(nextRole);
      if (nextRole === 'staff') {
        setPage('operations');
        setOperationTab('out');
      }
      await new Promise((resolve) => window.setTimeout(resolve, 150));
      setToken(result.token);
      setPassword('');
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function save(nextData, successMessage = 'Saved successfully') {
    setBusy(true);
    setNotice('');

    const payload = normalizeData(nextData);
    const changes = {
      entries: diffEntities(data.entries, payload.entries),
      outs: diffEntities(data.outs, payload.outs),
      products: diffEntities(data.products, payload.products),
      categories: diffNames(data.categories, payload.categories),
      suppliers: diffNames(data.suppliers, payload.suppliers),
      units: diffNames(data.units, payload.units),
    };

    try {
      const response = await fetch('/api/data/mutate', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ changes }),
      });

      const result = await response.json().catch(() => ({}));

      if (response.status === 401) {
        logout();
        throw new Error('Session expire. Dobara login karein.');
      }

      if (!response.ok) {
        throw new Error(
          result.error || `Save failed (${response.status})`
        );
      }

      setData(normalizeData(result.data || payload));
      setUndoRestoreAvailable(false);
      setBackupNotice('');
      setNotice(successMessage);
      return true;
    } catch (error) {
      setNotice(error.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function downloadBackup() {
    setBackupBusy(true);
    setBackupNotice('');
    try {
      const response = await fetch('/api/data/backup', { headers: headers() });
      if (response.status === 401) {
        logout();
        throw new Error('Session khatam ho gaya. Dobara login karein.');
      }
      if (!response.ok) throw new Error('Backup download nahi ho saka. Dobara try karein.');

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const now = new Date();
      const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
      link.href = url;
      link.download = `Shiv-Hardware-Backup-${date}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      try {
        const ts = new Date().toISOString();
        localStorage.setItem('shiv_last_backup', ts);
        setLastBackupAt(ts);
      } catch {}
      setBackupNotice('Poora backup download ho gaya. Is file ko phone/PC aur Google Drive mein sambhal kar rakhein.');
    } catch (error) {
      setBackupNotice(error.message || 'Backup download nahi ho saka.');
    } finally {
      setBackupBusy(false);
    }
  }

  async function restoreBackup(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    setBackupBusy(true);
    setBackupNotice('');
    try {
      const backup = JSON.parse(await file.text());
      const fields = ['entries', 'outs', 'categories', 'products', 'suppliers', 'units'];
      if (
        backup?.format !== 'shiv-hardware-stock-backup' ||
        !backup.data ||
        fields.some((field) => !Array.isArray(backup.data[field]))
      ) {
        throw new Error('Ye Shiv Hardware ka sahi backup file nahi hai.');
      }

      const confirmed = window.confirm(
        `Is backup mein ${backup.data.entries.length} stock-in aur ${backup.data.outs.length} stock-out entries hain. Restore karne se abhi ka app data is backup se replace hoga. Aage badhein?`
      );
      if (!confirmed) return;

      const response = await fetch('/api/data/restore', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ backup }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 401) {
        logout();
        throw new Error('Session khatam ho gaya. Dobara login karein.');
      }
      if (!response.ok || !result.data) {
        throw new Error(result.error || 'Backup restore nahi ho saka.');
      }

      setData(normalizeData(result.data));
      setUndoRestoreAvailable(true);
      setBackupNotice('Backup restore ho gaya. Restore se pehle wala data app mein safety copy ke roop mein rakha gaya hai.');
      setNotice('Backup restore successfully ho gaya.');
    } catch (error) {
      setBackupNotice(error.message || 'Backup file read nahi ho saki.');
    } finally {
      event.target.value = '';
      setBackupBusy(false);
    }
  }

  async function undoLastRestore() {
    if (!window.confirm('Restore se pehle wala data wapas lana hai?')) return;
    setBackupBusy(true);
    setBackupNotice('');
    try {
      const response = await fetch('/api/data/restore/undo', {
        method: 'POST',
        headers: headers(),
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 401) {
        logout();
        throw new Error('Session khatam ho gaya. Dobara login karein.');
      }
      if (!response.ok || !result.data) {
        throw new Error(result.error || 'Pichhla data wapas nahi aa saka.');
      }
      setData(normalizeData(result.data));
      setUndoRestoreAvailable(false);
      setBackupNotice('Restore se pehle wala data wapas aa gaya.');
      setNotice('Purana data restore ho gaya.');
    } catch (error) {
      setBackupNotice(error.message || 'Pichhla data wapas nahi aa saka.');
    } finally {
      setBackupBusy(false);
    }
  }

  // --------------------
  // PRODUCT MASTER
  // --------------------

  const productList = useMemo(() => {
    const map = new Map();

    data.products.forEach((item) => {
      const product = normalizeProduct(item);
      if (product.name) {
        map.set(product.name.toLowerCase(), product);
      }
    });

    // Older stock entries may contain products
    // which are not present in Product Master.
    data.entries.forEach((entry) => {
      if (!entry.product) return;

      const key = String(entry.product).toLowerCase();
      const saved = map.get(key);
      if (!saved) {
        map.set(key, {
          id: entry.product,
          name: entry.product,
          category: entry.category || '',
          price: num(entry.price),
          supplier: entry.supplier || '',
          unit: entry.unit || 'PCS',
          pcsPerBox: Math.max(1, num(entry.pcs) || 1),
          openBoxAllowed: false,
        });
      } else {
        if (!saved.category && entry.category) saved.category = entry.category;
        if (!saved.price && num(entry.price)) saved.price = num(entry.price);
        if (!saved.supplier && entry.supplier) saved.supplier = entry.supplier;
        if (!saved.unit && entry.unit) saved.unit = entry.unit;
        if (!saved.pcsPerBox) saved.pcsPerBox = Math.max(1, num(entry.pcs) || 1);
      }
    });

    return [...map.values()].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
  }, [data.products, data.entries]);

  async function addProduct(event) {
    event.preventDefault();

    const name = productDraft.name.trim();
    const category = (
      productDraft.newCategory || productDraft.category
    ).trim();

    const price = num(productDraft.price);

    if (!name) {
      return setNotice('Product ka naam enter karein');
    }

    if (!category) {
      return setNotice('Category select ya add karein');
    }

    if (price < 0) {
      return setNotice('Price valid enter karein');
    }

    const alreadyExists = productList.some(
      (item) => item.name.toLowerCase() === name.toLowerCase()
    );

    if (alreadyExists) {
      return setNotice('Ye product pehle se maujood hai');
    }

    const nextCategories = data.categories.some(
      (item) => item.toLowerCase() === category.toLowerCase()
    )
      ? data.categories
      : [...data.categories, category];
      

    const newProduct = {
      id: makeId(),
      name,
      category,
      price,
      openBoxAllowed: Boolean(productDraft.openBoxAllowed),
    };

    const success = await save({
      ...data,
      categories: nextCategories,
      products: [...data.products, newProduct],
    }, 'Product successfully add ho gaya');

    if (success) {
      setProductDraft({
        name: '',
        category: '',
        price: '',
        newCategory: '',
        openBoxAllowed: false,
      });
    }
  }

  async function deleteProduct(product) {
    const used = data.entries.some(
      (entry) => entry.product === product.name
    );

    if (used) {
      return setNotice(
        'Ye product stock entries mein use ho raha hai. Pehle related records check karein.'
      );
    }

    if (!window.confirm(`${product.name} delete karein?`)) {
      return;
    }

    await save({
      ...data,
      products: data.products.filter(
        (item) => normalizeProduct(item).name !== product.name
      ),
    });
  }

  async function setProductOpenBoxPermission(product, allowed) {
    const savedProducts = data.products.map(normalizeProduct);
    const existing = savedProducts.find((item) => item.name.toLowerCase() === product.name.toLowerCase());
    const updated = existing
      ? { ...existing, openBoxAllowed: allowed }
      : { ...product, openBoxAllowed: allowed };
    const products = existing
      ? savedProducts.map((item) => item.name.toLowerCase() === product.name.toLowerCase() ? updated : item)
      : [...savedProducts, updated];
    await save({ ...data, products }, `${product.name}: Open Box ${allowed ? 'permission on' : 'permission off'}`);
  }

  async function setProductMinBoxes(product, value) {
    const minBoxes = Math.max(0, Math.floor(num(value)));
    const savedProducts = data.products.map(normalizeProduct);
    const existing = savedProducts.find((item) => item.name.toLowerCase() === product.name.toLowerCase());
    const updated = existing
      ? { ...existing, minBoxes }
      : { ...product, minBoxes };
    const products = existing
      ? savedProducts.map((item) => item.name.toLowerCase() === product.name.toLowerCase() ? updated : item)
      : [...savedProducts, updated];
    await save({ ...data, products }, `${product.name}: Min alert ${minBoxes > 0 ? `${minBoxes} Box` : 'default'} set.`);
  }

  async function applyAuditAdjustment(item, countedBoxes) {
    const diff = countedBoxes - item.available;
    if (diff === 0) return;
    if (diff > 0) {
      const entry = {
        id: makeId(),
        product: item.product,
        category: item.category || '',
        supplier: item.supplier || '',
        unit: item.unit || 'PCS',
        boxes: diff,
        pcs: item.pcsPerBox || 1,
        partialPcs: 0,
        price: num(item.price),
        note: `Physical Audit Adjustment (Counted: ${countedBoxes}, System: ${item.available})`,
        createdAt: new Date().toISOString(),
      };
      const ok = await save({ ...data, entries: [...data.entries, entry] }, `${item.product}: +${diff} Box audit adjustment saved.`);
      if (ok) {
        setAuditCounts((prev) => {
          const next = { ...prev };
          delete next[item.key];
          return next;
        });
      }
    } else {
      const outBoxes = Math.abs(diff);
      const record = {
        id: makeId(),
        product: item.product,
        supplier: item.supplier || '',
        staffName: 'Audit',
        boxes: outBoxes,
        mode: 'boxes',
        note: `Physical Audit Adjustment (Counted: ${countedBoxes}, System: ${item.available})`,
        createdAt: new Date().toISOString(),
      };
      const ok = await save({ ...data, outs: [...data.outs, record] }, `${item.product}: −${outBoxes} Box audit adjustment saved.`);
      if (ok) {
        setAuditCounts((prev) => {
          const next = { ...prev };
          delete next[item.key];
          return next;
        });
      }
    }
  }

  const openBoxProducts = useMemo(
    () => productList.filter((item) => item.openBoxAllowed),
    [productList]
  );

 
  // --------------------
  // STOCK CALCULATION
  // --------------------

  const stock = useMemo(() => {
    const map = new Map();

    // Build stock batches using product, supplier,
    // category and PCS-per-box.
    data.entries.forEach((entry) => {
      const product = entry.product || 'Unknown';
      const category = entry.category || '';
      const supplier = entry.supplier || '';
      const unit = entry.unit || 'PCS';
      const pcsPerBox = Math.max(1, num(entry.pcs) || 1);

      const key = [
        product,
        supplier,
        category,
        pcsPerBox,
      ].join('::');

      if (!map.has(key)) {
        map.set(key, {
          key,
          product,
          category,
          supplier,
          unit,
          pcsPerBox,
          incoming: 0,
          outgoing: 0,
          incomingPcs: 0,
          outgoingPcs: 0,
          price: num(entry.price),
        });
      }

      const row = map.get(key);
      const boxes = num(entry.boxes);

      row.incoming += boxes;
      row.incomingPcs += boxes * pcsPerBox + num(entry.partialPcs);
      row.openBoxAllowed = Boolean(productList.find((item) => item.name.toLowerCase() === String(product).toLowerCase())?.openBoxAllowed);

      if (entry.price !== undefined) {
        row.price = num(entry.price);
      }
    });

    const batches = [...map.values()];
    productList.filter((item) => item.openBoxAllowed).forEach((item) => {
      if (batches.some((batch) => batch.product.toLowerCase() === item.name.toLowerCase())) return;
      const pcsPerBox = Math.max(1, num(item.pcsPerBox) || 1);
      batches.push({
        key: [item.name, '', item.category || '', pcsPerBox].join('::'),
        product: item.name, category: item.category || '', supplier: '', unit: 'PCS', pcsPerBox,
        incoming: 0, outgoing: 0, incomingPcs: 0, outgoingPcs: 0, price: num(item.price),
        openBoxAllowed: true,
      });
    });

    // Apply full-box issues and piece-level Open Box issues to stock lots.
    data.outs.forEach((outEntry) => {
      const matching = batches
        .filter((batch) => {
          if (batch.product !== outEntry.product) return false;

          if (
            outEntry.supplier &&
            batch.supplier !== outEntry.supplier
          ) return false;

          if (
            outEntry.category &&
            batch.category !== outEntry.category
          ) return false;

          if (outEntry.mode === 'open-box' && outEntry.stockKey) {
            return batch.key === outEntry.stockKey;
          }

          return true;
        })
        .sort((a, b) => a.key.localeCompare(b.key));

      if (outEntry.mode === 'open-box') {
        let remainingPcs = num(outEntry.quantityPcs ?? outEntry.boxes);
        for (const batch of matching) {
          if (remainingPcs <= 0) break;
          const availablePcs = Math.max(0, batch.incomingPcs - batch.outgoingPcs);
          const usedPcs = Math.min(availablePcs, remainingPcs);
          batch.outgoingPcs += usedPcs;
          remainingPcs -= usedPcs;
        }
        return;
      }

      let remainingBoxes = num(outEntry.boxes);

      for (const batch of matching) {
        if (remainingBoxes <= 0) break;

        const availablePcs = Math.max(0, batch.incomingPcs - batch.outgoingPcs);
        const availableBoxes = Math.floor(availablePcs / batch.pcsPerBox);

        const usedBoxes = Math.min(
          Math.max(0, availableBoxes),
          remainingBoxes
        );

        batch.outgoing += usedBoxes;
        batch.outgoingPcs +=
          usedBoxes * batch.pcsPerBox;

        remainingBoxes -= usedBoxes;
      }
    });

    return batches.map((batch) => {
      const available = batch.incoming - batch.outgoing;
      const availablePcs =
        batch.incomingPcs - batch.outgoingPcs;
      const availableBoxes = Math.floor(Math.max(0, availablePcs) / batch.pcsPerBox);

      const masterMeta = productList.find(
        (p) => p.name.toLowerCase() === String(batch.product || '').toLowerCase()
      );
      return {
        ...batch,
        minBoxes: Math.max(0, num(masterMeta?.minBoxes)),
        available: Math.min(available, availableBoxes),
        availablePcs,
        loosePcs: Math.max(0, availablePcs) % batch.pcsPerBox,
        totalInAmount:
          batch.incomingPcs * batch.price,
        totalOutAmount:
          batch.outgoingPcs * batch.price,
        availableAmount:
          availablePcs * batch.price,
      };
    });
  }, [data.entries, data.outs, productList]);

  const totalAvailable = stock.reduce(
    (sum, item) => sum + item.available,
    0
  );

  // --------------------
  // STOCK IN
  // --------------------

  function selectProductForStockIn(name) {
    const selected = productList.find(
      (item) => item.name.toLowerCase() === name.trim().toLowerCase()
    );

    setForm((previous) => ({
      ...previous,
      product: name,
      category: selected ? (selected.category || '') : (previous.product === name ? previous.category : ''),
      supplier: selected ? (selected.supplier || '') : (previous.product === name ? previous.supplier : ''),
      unit: selected ? (selected.unit || 'PCS') : (previous.product === name ? previous.unit : 'PCS'),
      pcs: selected ? String(Math.max(1, num(selected.pcsPerBox) || 1)) : (previous.product === name ? previous.pcs : '1'),
      price: selected ? String(num(selected.price)) : (previous.product === name ? previous.price : ''),
      openBoxAllowed: selected ? Boolean(selected.openBoxAllowed) : (previous.product === name && previous.openBoxAllowed),
      partialPcs: '',
    }));
  }

  async function addIn(event) {
    event.preventDefault();

    const boxes = num(form.boxes);
    const partialPcs = num(form.partialPcs);
    const pcsPerBox = Math.max(1, num(form.pcs) || 1);
    if (!form.product.trim() || boxes < 0 || (boxes === 0 && partialPcs <= 0)) {
      return setNotice(
        'Product aur kam se kam ek full box ya partial PCS bharna zaroori hai'
      );
    }
    if (!Number.isInteger(boxes) || !Number.isInteger(partialPcs) || partialPcs < 0 || partialPcs >= pcsPerBox) return setNotice(`Partial PCS 0 se ${pcsPerBox - 1} tak bharein; poore ${pcsPerBox} PCS ko Box mein gina jayega.`);
    if (partialPcs > 0 && !form.openBoxAllowed) return setNotice('Partial box PCS lene ke liye pehle is product ka Open Box option on karein.');

    const productName = form.product.trim();

    const { openBoxAllowed, ...stockInFields } = form;
    const entry = {
      ...stockInFields,
      id: makeId(),
      product: productName,
      boxes,
      pcs: Math.max(1, num(form.pcs)),
      partialPcs,
      price: num(form.price),
      createdAt: new Date().toISOString(),
    };

    const category = form.category.trim();

    const categories = category && !data.categories.some(
      (item) => item.toLowerCase() === category.toLowerCase()
    )
      ? [...data.categories, category]
      : data.categories;
    
    const supplier = form.supplier.trim();

    const suppliers = supplier && !data.suppliers.some(
      (item) => item.toLowerCase() === supplier.toLowerCase()
    )
      ? [...data.suppliers, supplier]
      : data.suppliers;

    const products = data.products.map(normalizeProduct);
    const existingProductIndex = products.findIndex((item) => item.name.toLowerCase() === productName.toLowerCase());
    if (existingProductIndex >= 0) {
      products[existingProductIndex] = {
        ...products[existingProductIndex],
        category: category || products[existingProductIndex].category,
        price: num(form.price) || products[existingProductIndex].price,
        supplier: supplier || products[existingProductIndex].supplier || '',
        unit: form.unit || products[existingProductIndex].unit || 'PCS',
        pcsPerBox: Math.max(1, num(form.pcs) || 1),
        openBoxAllowed: Boolean(openBoxAllowed),
      };
    } else {
      products.push({
        id: makeId(),
        name: productName,
        category,
        price: num(form.price),
        supplier,
        unit: form.unit || 'PCS',
        pcsPerBox: Math.max(1, num(form.pcs) || 1),
        openBoxAllowed: Boolean(openBoxAllowed),
      });
    }

    const success = await save({
  ...data,
  categories,
  suppliers,
  products,
  entries: [...data.entries, entry],
}, 'Stock In successfully save ho gaya');

    if (success) {
      setForm((previous) => ({
        ...previous,
        product: '',
        boxes: '',
        partialPcs: '',
        price: '',
        note: '',
        openBoxAllowed: false,
      }));
    }
  }

  function downloadBulkTemplate() {
    const workbook = XLSX.utils.book_new();
    const stockSheet = XLSX.utils.aoa_to_sheet([[
      'Product', 'Category', 'Party', 'Unit', 'Boxes',
      'PCS per Box', 'Rate per PCS', 'Note', 'Open Box', 'Partial PCS',
    ]]);
    stockSheet['!cols'] = [
      { wch: 26 }, { wch: 20 }, { wch: 24 }, { wch: 14 },
      { wch: 12 }, { wch: 15 }, { wch: 16 }, { wch: 32 }, { wch: 14 }, { wch: 14 },
    ];
    stockSheet['!autofilter'] = { ref: 'A1:J1' };
    XLSX.utils.book_append_sheet(workbook, stockSheet, 'Stock In');
    XLSX.writeFile(workbook, 'Shiv-Hardware-Bulk-Stock-Template.xlsx');
  }

  async function importBulkStock(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    setNotice('');
    setBulkImportIssues([]);
    setBulkImportSummary('');
    setBulkImportZeroQty([]);

    try {
      if (file.size > MAX_BULK_FILE_BYTES) {
        throw new Error('Excel file 2 MB se badi hai. Upload se pehle file size 2 MB ya usse kam karein.');
      }
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const sheet = workbook.Sheets['Stock In'];
      if (!sheet) {
        throw new Error('Excel file mein “Stock In” naam ka tab nahi mila. App se blank template download karke usi mein entries bharein.');
      }

      const rows = XLSX.utils.sheet_to_json(sheet, {
        header: 1,
        defval: '',
        raw: true,
        blankrows: true,
      });
      if (rows.length < 2) {
        throw new Error('Excel file mein upload karne ke liye koi data row nahi hai.');
      }

      const headers = rows[0].map(importHeader);
      const aliases = {
        product: ['product', 'productname', 'item', 'itemname'],
        category: ['category', 'productcategory'],
        supplier: ['party', 'partyname', 'supplier', 'supplierparty'],
        unit: ['unit', 'units'],
        boxes: ['boxes', 'box', 'boxquantity', 'quantity', 'qty'],
        pcs: ['pcsperbox', 'piecesperbox', 'pcsbox', 'piecesbox'],
        price: ['rateperpcs', 'rateperpiece', 'priceperpcs', 'rate', 'price'],
        note: ['note', 'notes', 'remark', 'remarks'],
        openBox: ['openbox', 'allowopenbox', 'openboxallowed'],
        partialPcs: ['partialpcs', 'loosepcs', 'openboxpcs'],
      };
      const column = Object.fromEntries(Object.entries(aliases).map(([key, names]) => [
        key,
        headers.findIndex((header) => names.includes(header)),
      ]));
      const missing = ['product', 'boxes'].filter((key) => column[key] < 0);
      if (missing.length) {
        throw new Error(`Zaroori heading nahi mili: ${missing.join(', ')}. Blank template ke headings bilkul waise hi rakhein.`);
      }

      const errors = [];
      const imported = [];
      rows.slice(1).forEach((row, index) => {
        if (!row.some((cell) => String(cell ?? '').trim())) return;

        const line = index + 2;
        const value = (key) => column[key] >= 0 ? row[column[key]] : '';
        const product = String(value('product') ?? '').trim();
        const boxesText = String(value('boxes') ?? '').trim();
        const boxes = boxesText ? importNumber(value('boxes')) : 0;
        const partialPcsText = String(value('partialPcs') ?? '').trim();
        const partialPcs = partialPcsText ? importNumber(value('partialPcs')) : 0;
        const pcsText = String(value('pcs') ?? '').trim();
        const pcs = pcsText ? importNumber(value('pcs')) : 1;
        const priceText = String(value('price') ?? '').trim();
        const price = priceText ? importNumber(value('price')) : 0;
        const openBoxText = String(value('openBox') ?? '').trim().toLowerCase();
        let openBoxAllowed = null;
        let validOpenBox = true;
        if (openBoxText) {
          if (['yes', 'y', 'true', '1', 'on'].includes(openBoxText)) openBoxAllowed = true;
          else if (['no', 'n', 'false', '0', 'off'].includes(openBoxText)) openBoxAllowed = false;
          else {
            validOpenBox = false;
            errors.push(`Row ${line}: Open Box mein sirf Yes ya No bharein; khaali bhi chhod sakte hain.`);
          }
        }

        if (!product) errors.push(`Row ${line}: Product ka naam bharein.`);
        if (!Number.isInteger(boxes) || boxes < 0) errors.push(`Row ${line}: Boxes mein 0 ya usse zyada poori quantity bharein.`);
        if (!Number.isInteger(partialPcs) || partialPcs < 0) errors.push(`Row ${line}: Partial PCS mein 0 ya positive poori quantity bharein.`);
        if (!Number.isFinite(pcs) || pcs <= 0) errors.push(`Row ${line}: PCS per Box mein 0 se badi quantity ya khaali value rakhein.`);
        if (Number.isFinite(partialPcs) && Number.isFinite(pcs) && partialPcs >= pcs && partialPcs > 0) errors.push(`Row ${line}: Partial PCS, PCS per Box se kam hona chahiye.`);
        if (!Number.isFinite(price) || price < 0) errors.push(`Row ${line}: Rate per PCS mein sahi zero ya usse badi rakam bharein.`);

        if (product && Number.isInteger(boxes) && boxes >= 0 && Number.isInteger(partialPcs) && partialPcs >= 0 && partialPcs < pcs && Number.isFinite(pcs) && pcs > 0 && Number.isFinite(price) && price >= 0 && validOpenBox) {
          imported.push({
            product,
            category: String(value('category') ?? '').trim(),
            supplier: String(value('supplier') ?? '').trim(),
            unit: String(value('unit') ?? '').trim() || 'PCS',
            unitProvided: Boolean(String(value('unit') ?? '').trim()),
            boxes,
            partialPcs,
            pcs,
            price,
            priceProvided: Boolean(priceText),
            pcsProvided: Boolean(pcsText),
            note: String(value('note') ?? '').trim(),
            openBoxAllowed,
            sourceRow: line,
          });
        }
      });

      const permissionByProduct = new Map();
      imported.forEach((item) => {
        if (item.openBoxAllowed === null) return;
        const key = item.product.toLowerCase();
        const previous = permissionByProduct.get(key);
        if (previous && previous.value !== item.openBoxAllowed) {
          errors.push(`Row ${item.sourceRow}: ${item.product} ke liye Excel mein Open Box ka Yes/No alag-alag hai. Ek hi setting rakhein.`);
        } else if (!previous) {
          permissionByProduct.set(key, { value: item.openBoxAllowed, sourceRow: item.sourceRow });
        }
      });

      if (!imported.length && !errors.length) {
        throw new Error('Stock In tab mein koi bhari hui row nahi mili.');
      }
      if (errors.length) {
        setBulkImportIssues(errors.slice(0, 20));
        setNotice(`File save nahi hui. ${errors.length} row mein galti mili; pehle unhe theek karke dobara upload karein.`);
        return;
      }

      const products = data.products.map(normalizeProduct);
      const productMap = new Map(products.map((item) => [item.name.toLowerCase(), item]));
      imported.forEach((item) => {
        const existing = productMap.get(item.product.toLowerCase());
        const permission = permissionByProduct.get(item.product.toLowerCase())?.value ?? Boolean(existing?.openBoxAllowed);
        if (item.partialPcs > 0 && !permission) errors.push(`Row ${item.sourceRow}: Partial PCS ke liye Open Box Yes zaroori hai.`);
      });
      if (errors.length) {
        setBulkImportIssues(errors.slice(0, 20));
        setNotice(`File save nahi hui. ${errors.length} row mein galti mili; pehle unhe theek karke dobara upload karein.`);
        return;
      }
      const normalizedImport = imported.map((item) => {
        const key = item.product.toLowerCase();
        const existing = productMap.get(key);
        const explicitPermission = permissionByProduct.get(key)?.value;
        if (existing) {
          if (item.category) existing.category = item.category;
          if (item.supplier) existing.supplier = item.supplier;
          if (item.unitProvided) existing.unit = item.unit;
          if (item.pcsProvided) existing.pcsPerBox = item.pcs;
          if (item.priceProvided) existing.price = item.price;
          if (explicitPermission !== undefined) existing.openBoxAllowed = explicitPermission;
          return { ...item, product: existing.name };
        }
        const product = {
          id: makeId(),
          name: item.product,
          category: item.category,
          price: item.price,
          supplier: item.supplier,
          unit: item.unit || 'PCS',
          pcsPerBox: item.pcsProvided ? item.pcs : 1,
          openBoxAllowed: explicitPermission ?? false,
        };
        products.push(product);
        productMap.set(key, product);
        return { ...item, product: product.name };
      });

      const timestamp = new Date().toISOString();
      const stockRows = normalizedImport.filter((item) => item.boxes > 0 || item.partialPcs > 0);
      const entries = stockRows.map((item) => {
        const { openBoxAllowed: _openBoxAllowed, sourceRow: _sourceRow, priceProvided: _priceProvided, pcsProvided: _pcsProvided, unitProvided: _unitProvided, ...entry } = item;
        return { ...entry, id: makeId(), createdAt: timestamp };
      });
      const uploadedQtyByProduct = new Map();
      normalizedImport.forEach((item) => {
        const key = item.product.toLowerCase();
        uploadedQtyByProduct.set(key, (uploadedQtyByProduct.get(key) || 0) + item.boxes * item.pcs + item.partialPcs);
      });
      const zeroQtyProducts = normalizedImport
        .filter((item) => uploadedQtyByProduct.get(item.product.toLowerCase()) === 0)
        .filter((item, index, list) => list.findIndex((candidate) => candidate.product.toLowerCase() === item.product.toLowerCase()) === index)
        .map((item) => ({ product: item.product, quantity: 0 }));
      const categories = addUniqueNames(data.categories, normalizedImport.map((item) => item.category).filter(Boolean));
      const suppliers = addUniqueNames(data.suppliers, normalizedImport.map((item) => item.supplier).filter(Boolean));
      const units = addUniqueNames(data.units, normalizedImport.map((item) => item.unit).filter(Boolean));

      const newProductsCount = products.length - data.products.length;
      const newlyEnabledCount = [...permissionByProduct.values()].filter((item) => item.value).length;
      setPendingBulkImport({
        entries,
        products,
        categories,
        suppliers,
        units,
        zeroQtyProducts,
        newProductsCount,
        newCategoriesCount: categories.length - data.categories.length,
        newSuppliersCount: suppliers.length - data.suppliers.length,
        newUnitsCount: units.length - data.units.length,
        newlyEnabledCount,
      });
      setBulkImportSummary('');
      setNotice(`Preview ready: ${entries.length} stock entries confirm karke save karein.`);
    } catch (error) {
      setNotice(error.message || 'Excel file read nahi ho saki.');
    } finally {
      event.target.value = '';
    }
  }

  async function confirmBulkImport() {
    if (!pendingBulkImport) return;
    const p = pendingBulkImport;
    const success = await save({
      ...data,
      entries: [...data.entries, ...p.entries],
      products: p.products,
      categories: p.categories,
      suppliers: p.suppliers,
      units: p.units,
    }, `${p.entries.length} stock entries aur product details save ho gayi hain.`);

    if (success) {
      setBulkImportSummary(`${p.entries.length} stock entries save hui. ${p.zeroQtyProducts.length} zero-quantity product ki details sirf Product Master mein save hui; unki Stock In history nahi bani. ${p.newProductsCount} naye product, ${p.newCategoriesCount} category, ${p.newSuppliersCount} party aur ${p.newUnitsCount} unit add hue. Excel se ${p.newlyEnabledCount} product ke liye Open Box enabled hua.`);
      setBulkImportZeroQty(p.zeroQtyProducts);
      setPendingBulkImport(null);
    }
  }

  // --------------------
  // STOCK OUT
  // --------------------

  const outProduct = productList.find((item) => item.name === out.product);
  const openBoxAllowed = Boolean(outProduct?.openBoxAllowed);
  const outStockCandidates = useMemo(
    () => stock.filter((item) => item.product === out.product && item.availablePcs > 0 && (!out.supplier || item.supplier === out.supplier)),
    [stock, out.product, out.supplier]
  );

  const availableForOut = useMemo(() => {
    if (!out.product) return 0;

    const candidates = outStockCandidates;
    if (out.mode === 'open-box') {
      const selected = candidates.find((item) => item.key === out.stockKey) || (candidates.length === 1 ? candidates[0] : null);
      return selected?.availablePcs || 0;
    }
    return candidates.reduce((sum, item) => sum + item.available, 0);
  }, [out.product, out.mode, out.stockKey, outStockCandidates]);

  function selectProductForStockOut(name) {
    const productLots = stock.filter((item) => item.product === name && item.availablePcs > 0);
    const suppliers = [...new Set(productLots.map((item) => item.supplier).filter(Boolean))];
    setOut((previous) => ({
      ...previous,
      product: name,
      supplier: suppliers.length === 1 ? suppliers[0] : '',
      mode: 'boxes',
      stockKey: '',
      boxes: '',
    }));
  }

  const selectedOutStock = outStockCandidates.find((item) => item.key === out.stockKey)
    || (outStockCandidates.length === 1 ? outStockCandidates[0] : null);
  const outProductDetails = {
    category: selectedOutStock?.category || outProduct?.category || '',
    supplier: selectedOutStock?.supplier || out.supplier || (outStockCandidates.length > 1 ? 'Multiple parties' : outProduct?.supplier || ''),
    unit: selectedOutStock?.unit || outProduct?.unit || 'PCS',
    pcsPerBox: selectedOutStock?.pcsPerBox || outProduct?.pcsPerBox || 0,
    price: selectedOutStock?.price ?? outProduct?.price ?? 0,
  };
  const outAvailableParties = [...new Set(
    stock.filter((item) => item.product === out.product && item.availablePcs > 0).map((item) => item.supplier).filter(Boolean)
  )].sort();

  async function addOut(event) {
    event.preventDefault();
     
    const quantity = num(out.boxes);

    if (out.mode === 'open-box' && !openBoxAllowed) {
      return setNotice('Is product ke liye Open Box permission nahi hai. Products mein pehle permission on karein.');
    }

    if (!out.product || quantity <= 0) {
      return setNotice('Product aur quantity select karein');
    }

    if (quantity > availableForOut) {
      return setNotice(
        `Available stock ${availableForOut} hai`
      );
    }
     
    
    if (out.mode === 'open-box' && outStockCandidates.length > 1 && !out.stockKey) {
      return setNotice('Open Box stock lot / party select karein');
    }

    const record = {
  ...out,
  id: makeId(),
  staffName: out.staffName.trim(),
      boxes: out.mode === 'open-box' ? 0 : quantity,
      quantityPcs: out.mode === 'open-box' ? quantity : undefined,
  createdAt: new Date().toISOString(),
};

    const success = await save({
      ...data,
      outs: [...data.outs, record],
    }, 'Stock Out successfully save ho gaya');
    

    if (success) {
      setOut({
      product: '',
      supplier: '',
      staffName: '',
      boxes: '',
      note: '',
      mode: 'boxes',
      stockKey: '',
      });
    }
  }
    function startEditStockIn(record) {
    setEditingStockIn({
      ...record,
      product: record.product || '',
      category: record.category || '',
      supplier: record.supplier || '',
      unit: record.unit || 'PCS',
      pcs: record.pcs || 1,
      boxes: record.boxes || 1,
      price: record.price ?? '',
      note: record.note || '',
      partialPcs: record.partialPcs || 0,
    });
  }

  function startEditStockOut(record) {
    setEditingStockOut({
      ...record,
      product: record.product || '',
      supplier: record.supplier || '',
      staffName: record.staffName || '',
      boxes: record.mode === 'open-box' ? (record.quantityPcs ?? record.boxes ?? 1) : (record.boxes || 1),
      note: record.note || '',
    });
  }

  async function saveEditedStockIn(event) {
    event.preventDefault();

    if (!editingStockIn) return;

    if (
      !editingStockIn.product.trim() ||
      (num(editingStockIn.boxes) < 0 || (num(editingStockIn.boxes) === 0 && num(editingStockIn.partialPcs) <= 0))
    ) {
      return setNotice(
        'Product aur valid box quantity bharna zaroori hai'
      );
    }

    const updatedEntry = {
      ...editingStockIn,
      product: editingStockIn.product.trim(),
      category: editingStockIn.category.trim(),
      supplier: editingStockIn.supplier.trim(),
      unit: editingStockIn.unit || 'PCS',
      pcs: Math.max(1, num(editingStockIn.pcs)),
      boxes: num(editingStockIn.boxes),
      partialPcs: num(editingStockIn.partialPcs),
      price: num(editingStockIn.price),
      note: editingStockIn.note || '',
    };

    const success = await save(
      {
        ...data,
        entries: data.entries.map((item) =>
          item.id === updatedEntry.id
            ? updatedEntry
            : item
        ),
      },
      'Stock In successfully updated'
    );

    if (success) {
      setEditingStockIn(null);
    }
  }

  async function saveEditedStockOut(event) {
    event.preventDefault();

    if (!editingStockOut) return;

    const quantity = num(editingStockOut.boxes);

    if (!editingStockOut.product || quantity <= 0) {
      return setNotice(
        'Product aur valid quantity select karein'
      );
    }

    const originalRecord = data.outs.find(
      (item) => item.id === editingStockOut.id
    );

    if (!originalRecord) {
      setEditingStockOut(null);
      return setNotice('Stock Out record nahi mila');
    }

    const isOpenBox = originalRecord.mode === 'open-box';
    const matchingStock = stock.filter((item) => item.product === editingStockOut.product && (!editingStockOut.supplier || item.supplier === editingStockOut.supplier) && (!isOpenBox || !originalRecord.stockKey || item.key === originalRecord.stockKey));
    const originalQuantity = isOpenBox ? num(originalRecord.quantityPcs ?? originalRecord.boxes) : num(originalRecord.boxes);
    const available = matchingStock.reduce((sum, item) => sum + (isOpenBox ? item.availablePcs : item.available), 0) + (originalRecord.product === editingStockOut.product ? originalQuantity : 0);

    if (quantity > available) {
      return setNotice(
        `Available stock ${available} hai`
      );
    }

    const updatedOut = {
      ...editingStockOut,
      product: editingStockOut.product.trim(),
      supplier: editingStockOut.supplier.trim(),
      staffName: editingStockOut.staffName.trim(),
      boxes: isOpenBox ? 0 : quantity,
      quantityPcs: isOpenBox ? quantity : undefined,
      note: editingStockOut.note || '',
    };

    const success = await save(
      {
        ...data,
        outs: data.outs.map((item) =>
          item.id === updatedOut.id
            ? updatedOut
            : item
        ),
      },
      'Stock Out successfully updated'
    );

    if (success) {
      setEditingStockOut(null);
    }
  }
  async function deleteOut(record) {
    if (
      !window.confirm(
        'Stock-out delete karein? Quantity wapas stock mein jud jayegi.'
      )
    ) return;

    await save({
      ...data,
      outs: data.outs.filter(
        (item) => item.id !== record.id
      ),
    });
  }

  async function deleteEntry(record) {
    const relatedOuts = data.outs.some(
      (item) => item.product === record.product
    );

    if (relatedOuts) {
      return setNotice(
        'Is product ke stock-out records pehle check/delete karein.'
      );
    }

    if (!window.confirm('Stock-in entry delete karein?')) {
      return;
    }

    await save({
      ...data,
      entries: data.entries.filter(
        (item) => item.id !== record.id
      ),
    });
  }

  // --------------------
  // CATEGORY / SUPPLIER / UNIT MASTER
  // --------------------

  async function addMaster(type) {
    const value = (master[type] || '').trim();

    if (!value) {
      return setNotice('Naam enter karein');
    }

    if (
      data[type].some(
        (item) => item.toLowerCase() === value.toLowerCase()
      )
    ) {
      return setNotice('Ye pehle se maujood hai');
    }

    const success = await save({
      ...data,
      [type]: [...data[type], value],
    });

    if (success) {
      setMaster((previous) => ({
        ...previous,
        [type]: '',
      }));
    }
  }
  async function addQuickMaster(event) {
  event.preventDefault();

  const { type, value } = quickAdd;
  const name = value.trim();

  if (!name) {
    setNotice('Naam enter karein');
    return;
  }

  if (type === 'products') {
    const exists = productList.some(
      (item) => item.name.toLowerCase() === name.toLowerCase()
    );

    if (exists) {
      setNotice('Product pehle se maujood hai');
      return;
    }

    const product = {
      id: makeId(),
      name,
      category: form.category,
      price: num(form.price),
    };

    const success = await save({
      ...data,
      products: [...data.products, product],
    }, 'Product add ho gaya');

    if (success) {
      setForm((prev) => ({ ...prev, product: name }));
      setQuickAdd({ type: '', value: '' });
    }

    return;
  }

  const exists = data[type].some(
    (item) => item.toLowerCase() === name.toLowerCase()
  );

  if (exists) {
    setNotice('Ye pehle se maujood hai');
    return;
  }

  const success = await save({
    ...data,
    [type]: [...data[type], name],
  }, 'Successfully add ho gaya');

  if (success) {
    const field = {
      categories: 'category',
      suppliers: 'supplier',
      units: 'unit',
    }[type];

    setForm((prev) => ({
      ...prev,
      [field]: name,
    }));

    setQuickAdd({ type: '', value: '' });
  }
}
  async function deleteMaster(type, value) {
    const used = data.entries.some((entry) => {
      const field = {
        categories: 'category',
        suppliers: 'supplier',
        units: 'unit',
      }[type];

      return entry[field] === value;
    });

    if (used) {
      return setNotice(
        'Ye item stock entries mein use ho raha hai'
      );
    }

    if (!window.confirm(`${value} delete karein?`)) {
      return;
    }

    await save({
      ...data,
      [type]: data[type].filter((item) => item !== value),
    });
  }

  // --------------------
  // STOCK FILTERS + SORT
  // --------------------

  const filteredStock = useMemo(() => {
    let result = stock.filter((item) => {
      const text = [
        item.product,
        item.category,
        item.supplier,
      ].join(' ').toLowerCase();

      if (!text.includes(search.toLowerCase())) {
        return false;
      }

      if (
        categoryFilter !== 'all' &&
        item.category !== categoryFilter
      ) return false;

      if (
        supplierFilter !== 'all' &&
        item.supplier !== supplierFilter
      ) return false;

      return true;
    });

    result = [...result];

    switch (sortBy) {
      case 'name-desc':
        result.sort((a, b) =>
          b.product.localeCompare(a.product)
        );
        break;

      case 'qty-high':
        result.sort((a, b) => b.available - a.available);
        break;

      case 'qty-low':
        result.sort((a, b) => a.available - b.available);
        break;

      case 'price-high':
        result.sort((a, b) => b.price - a.price);
        break;

      case 'price-low':
        result.sort((a, b) => a.price - b.price);
        break;

      default:
        result.sort((a, b) =>
          a.product.localeCompare(b.product)
        );
    }
    result = result.filter((item) => Number(item.available) > 0);
    return result;
  }, [
    stock,
    search,
    categoryFilter,
    supplierFilter,
    sortBy,
  ]);

  // --------------------
// HISTORY SEARCH
// --------------------

const filteredHistoryEntries = useMemo(() => {
  const query = historySearch.trim().toLowerCase();

  return [...data.entries]
    .reverse()
    .filter((item) => {
      const itemDate = localDateKey(item.createdAt);

      if (historyFromDate && itemDate < historyFromDate) {
        return false;
      }

      if (historyToDate && itemDate > historyToDate) {
        return false;
      }

      if (!query) {
        return true;
      }

      const searchableText = [
        item.product,
        item.category,
        item.supplier,
        item.note,
        item.unit,
        item.price,
        item.boxes,
        item.createdAt,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      return searchableText.includes(query);
    });
}, [
  data.entries,
  historySearch,
  historyFromDate,
  historyToDate,
]);

const filteredHistoryOuts = useMemo(() => {
  const query = historySearch.trim().toLowerCase();

  return [...data.outs]
    .reverse()
    .filter((item) => {
      const itemDate = localDateKey(item.createdAt);

      if (historyFromDate && itemDate < historyFromDate) {
        return false;
      }

      if (historyToDate && itemDate > historyToDate) {
        return false;
      }

      if (!query) {
        return true;
      }

      const searchableText = [
        item.product,
        item.staffName,
        item.supplier,
        item.note,
        item.boxes,
        item.createdAt,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      return searchableText.includes(query);
    });
}, [
  data.outs,
  historySearch,
  historyFromDate,
  historyToDate,
]);

const applyHistoryQuickRange = (range) => {
  setHistoryQuickRange(range);
  setHistoryLimit(20);
  setExpandedHistoryId(null);
  const now = new Date();
  if (range === 'all') {
    setHistoryFromDate('');
    setHistoryToDate('');
  } else if (range === 'today') {
    const key = localDateKey(now);
    setHistoryFromDate(key);
    setHistoryToDate(key);
  } else if (range === '7d') {
    const start = new Date(now);
    start.setDate(start.getDate() - 6);
    setHistoryFromDate(localDateKey(start));
    setHistoryToDate(localDateKey(now));
  } else if (range === 'month') {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    setHistoryFromDate(localDateKey(start));
    setHistoryToDate(localDateKey(now));
  }
};

const historySummaryIn = useMemo(() => {
  return filteredHistoryEntries.reduce(
    (acc, item) => {
      const boxes = num(item.boxes);
      const units = num(item.pcs) * boxes + num(item.partialPcs);
      acc.count += 1;
      acc.totalBoxes += boxes;
      acc.totalUnits += units;
      acc.totalValue += units * num(item.price);
      return acc;
    },
    { count: 0, totalBoxes: 0, totalUnits: 0, totalValue: 0 }
  );
}, [filteredHistoryEntries]);

const historySummaryOut = useMemo(() => {
  return filteredHistoryOuts.reduce(
    (acc, item) => {
      acc.count += 1;
      if (item.mode === 'open-box') {
        acc.totalOpenPcs += num(item.quantityPcs ?? item.boxes);
      } else {
        acc.totalBoxes += num(item.boxes);
      }
      return acc;
    },
    { count: 0, totalBoxes: 0, totalOpenPcs: 0 }
  );
}, [filteredHistoryOuts]);

const quickStockIn = (item) => {
  setForm({
    product: item.product || '',
    category: item.category || '',
    supplier: item.supplier || '',
    unit: item.unit || 'PCS',
    boxes: '',
    pcs: String(item.pcsPerBox || 1),
    price: item.price ? String(item.price) : '',
    note: '',
    openBoxAllowed: Boolean(item.openBoxAllowed),
    partialPcs: '',
  });
  setPage('operations');
  setOperationTab('in');
  setNotice('');
  window.scrollTo({ top: 0, behavior: 'smooth' });
};

const quickStockOut = (item) => {
  setOut({
    product: item.product || '',
    supplier: item.supplier || '',
    staffName: '',
    boxes: '',
    note: '',
    mode: 'boxes',
    stockKey: item.key || '',
  });
  setPage('operations');
  setOperationTab('out');
  setNotice('');
  window.scrollTo({ top: 0, behavior: 'smooth' });
};

const smartAnalysis = useMemo(() => {
  const outPcsById = calculateHistoricalOutPcs(data.entries, data.outs);
  const closedMonths = Array.from({ length: Number(lookbackMonths) }, (_, index) => shiftMonthKey(reportMonth, index - Number(lookbackMonths)));
  const trendMonths = [...closedMonths, reportMonth];
  const outByMonth = new Map(trendMonths.map((month) => [month, 0]));
  const inByMonth = new Map(trendMonths.map((month) => [month, 0]));
  const outByProduct = new Map();
  const monthOutByProduct = new Map();
  const outMonthsByProduct = new Map();
  const openBoxByMonth = new Map(trendMonths.map((month) => [month, 0]));

  data.outs.forEach((item) => {
    const month = localDateKey(item.createdAt).slice(0, 7);
    const pcs = outPcsById.get(item.id) || 0;
    if (outByMonth.has(month)) outByMonth.set(month, outByMonth.get(month) + pcs);
    if (month === reportMonth && item.mode === 'open-box') openBoxByMonth.set(month, openBoxByMonth.get(month) + pcs);
    if (closedMonths.includes(month)) {
      outByProduct.set(item.product, (outByProduct.get(item.product) || 0) + pcs);
      if (!outMonthsByProduct.has(item.product)) outMonthsByProduct.set(item.product, new Set());
      outMonthsByProduct.get(item.product).add(month);
    }
    if (month === reportMonth) monthOutByProduct.set(item.product, (monthOutByProduct.get(item.product) || 0) + pcs);
  });
  data.entries.forEach((item) => {
    const month = localDateKey(item.createdAt).slice(0, 7);
    if (inByMonth.has(month)) inByMonth.set(month, inByMonth.get(month) + num(item.boxes) * Math.max(1, num(item.pcs) || 1) + num(item.partialPcs));
  });

  const rows = productList.map((product) => {
    const availablePcs = stock.filter((item) => item.product === product.name).reduce((sum, item) => sum + item.availablePcs, 0);
    const historicalUsePcs = outByProduct.get(product.name) || 0;
    const observedMonths = outMonthsByProduct.get(product.name);
    const firstObservedMonth = observedMonths ? closedMonths.findIndex((month) => observedMonths.has(month)) : -1;
    const effectiveMonths = firstObservedMonth >= 0 ? closedMonths.length - firstObservedMonth : Number(lookbackMonths);
    const averageMonthlyUse = historicalUsePcs / Math.max(1, effectiveMonths);
    const minimumStockPcs = Math.ceil(averageMonthlyUse * Number(minimumMonths));
    const targetStockPcs = Math.ceil(averageMonthlyUse * Number(targetMonths));
    const recommendedOrderPcs = Math.max(0, targetStockPcs - availablePcs);
    const status = historicalUsePcs === 0
      ? 'No recent usage'
      : availablePcs <= minimumStockPcs
        ? 'Order now'
        : recommendedOrderPcs > 0
          ? 'Plan order'
          : 'Healthy';
    return {
      ...product,
      availablePcs,
      historicalUsePcs,
      effectiveMonths: historicalUsePcs > 0 ? effectiveMonths : 0,
      averageMonthlyUse,
      minimumStockPcs,
      targetStockPcs,
      recommendedOrderPcs,
      monthUsePcs: monthOutByProduct.get(product.name) || 0,
      status,
    };
  }).sort((a, b) => b.recommendedOrderPcs - a.recommendedOrderPcs || b.averageMonthlyUse - a.averageMonthlyUse || a.name.localeCompare(b.name));

  const ranked = [...rows].filter((item) => item.historicalUsePcs > 0).sort((a, b) => b.averageMonthlyUse - a.averageMonthlyUse);
  const maxTrend = Math.max(1, ...trendMonths.map((month) => outByMonth.get(month) || 0));
  return {
    rows,
    trend: trendMonths.map((month) => ({
      month,
      label: new Date(`${month}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'short', year: '2-digit' }),
      stockOutPcs: outByMonth.get(month) || 0,
      stockInPcs: inByMonth.get(month) || 0,
      barHeight: Math.max(4, Math.round(((outByMonth.get(month) || 0) / maxTrend) * 100)),
    })),
    monthlyOutPcs: outByMonth.get(reportMonth) || 0,
    monthlyInPcs: inByMonth.get(reportMonth) || 0,
    monthlyOpenBoxPcs: openBoxByMonth.get(reportMonth) || 0,
    recommendedOrderPcs: rows.reduce((sum, item) => sum + item.recommendedOrderPcs, 0),
    productsToOrder: rows.filter((item) => item.recommendedOrderPcs > 0).length,
    fastMoving: ranked.slice(0, 3),
    noRecentUsage: rows.filter((item) => item.historicalUsePcs === 0).length,
    historyMonths: Number(lookbackMonths),
    targetMonths: Number(targetMonths),
    minimumMonths: Number(minimumMonths),
  };
}, [data.entries, data.outs, productList, stock, lookbackMonths, reportMonth, targetMonths, minimumMonths]);

  // --------------------
  // PDF REPORT
  // --------------------

  const pdfRows = useMemo(() => {
    return stock.filter((item) => {
      if (
        pdfCategory !== 'all' &&
        item.category !== pdfCategory
      ) return false;

      if (
        pdfSupplier !== 'all' &&
        item.supplier !== pdfSupplier
      ) return false;

      if (
        pdfOnlyAvailable &&
        item.available <= 0
      ) return false;

      return true;
    });
  }, [
    stock,
    pdfCategory,
    pdfSupplier,
    pdfOnlyAvailable,
  ]);

  

  // --------------------
  // LOGIN SCREEN
  // --------------------

  if (!token) {
    return (
      <main className="login-wrap">
        <form className="login-card" method="post" action="#" autoComplete="on" onSubmit={login}>
          <div className="login-logo"><img src="/shiv-hardware-logo.jpeg" alt="Shiv Hardware" /></div>

          <p className="login-eyebrow">INVENTORY MANAGEMENT</p>
          <h1>Welcome back</h1>
          <p className="login-subtitle">Sign in to manage your stock</p>

          <label htmlFor="login-username">
            Username
            <input
              id="login-username"
              name="username"
              type="text"
              value={username}
              onChange={(event) =>
                setUsername(event.target.value)
              }
              required
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </label>

          <label htmlFor="login-password">
            Password
            <input
              id="login-password"
              name="password"
              type="password"
              value={password}
              onChange={(event) =>
                setPassword(event.target.value)
              }
              required
              autoComplete="current-password"
            />
          </label>

          <button type="submit" disabled={busy}>
            {busy ? 'Logging in…' : 'Login'}
          </button>

          {notice && <p className="notice">{notice}</p>}
        </form>
        {/* QUICK ADD MASTER MODAL */}


      </main>
    );
  }

  const nav = isStaff
    ? [
        ['dashboard', 'Overview'],
        ['operations', 'Stock Out'],
        ['inventory', 'Inventory'],
      ]
    : [
        ['dashboard', 'Overview'],
        ['operations', 'Stock Operations'],
        ['inventory', 'Inventory'],
        ['masters', 'Products'],
        ['reports', 'Reports'],
        ['backup', 'Backup'],
      ];

  // --------------------
  // MAIN LAYOUT
  // --------------------
// --------------------
// MAIN LAYOUT
// --------------------

const exportExcel = () => {
  const headers = [
  'Product',
  'Category',
  ...(showParty ? ['Supplier / Party'] : []),
  'PCS / Box',
  'Available Stock',
  'Available PCS',
  'Loose PCS',
  'Open Box',
  ...(showPrice
    ? ['Rate / PCS', 'Total Amount']
    : []),
];

  const rows = pdfRows.map((item) => [
  item.product,
  item.category || '',
  ...(showParty ? [item.supplier || ''] : []),
  item.pcsPerBox,
  item.available,
  item.availablePcs,
  item.loosePcs,
  item.openBoxAllowed ? 'Allowed' : 'Off',
  ...(showPrice
    ? [item.price, item.availableAmount]
    : []),
]);

  const worksheetData = [headers, ...rows];

  const worksheet = XLSX.utils.aoa_to_sheet(
    worksheetData
  );

  worksheet['!cols'] = [
  { wch: 28 },
  { wch: 20 },
  ...(showParty ? [{ wch: 24 }] : []),
  { wch: 12 },
  { wch: 16 },
  { wch: 14 },
  { wch: 16 },
  { wch: 12 },
  ...(showPrice ? [{ wch: 14 }, { wch: 18 }] : []),
];

  const workbook = XLSX.utils.book_new();

  XLSX.utils.book_append_sheet(
    workbook,
    worksheet,
    'Current Stock'
  );

  XLSX.writeFile(
    workbook,
    'Shiv-Hardware-Stock-Report.xlsx'
  );
};

const printReport = () => {
  window.print();
};
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <b className="brand-logo"><img src="/shiv-hardware-logo.jpeg" alt="" /></b>
          <span>
            Shiv Hardware
            <small>Stock Manager</small>
          </span>
        </div>

        <nav>
          {nav.map(([key, label]) => (
            <button
              key={key}
              className={page === key ? 'active' : ''}
              onClick={() => {
                setPage(key);
                setNotice('');
              }}
            >
              {label}
            </button>
          ))}
        </nav>

        <button className="logout-btn" onClick={logout}>
          Logout
        </button>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div>
            <h1>
              {nav.find((item) => item[0] === page)?.[1]}
            </h1>
            <p>Namaste, welcome to your store</p>
          </div>

          <span className="status">
            {busy ? 'Saving…' : 'Connected'}
          </span>
        </header>

        {page === 'operations' && (
          <div className="tabs app-section-tabs" role="tablist" aria-label="Stock operations">
            {(isStaff ? [["out", "Stock Out"]] : [["in", "Stock In"], ["out", "Stock Out"], ["bulk", "Bulk Upload"]]).map(([key, label]) => (
              <button type="button" role="tab" aria-selected={operationTab === key} className={operationTab === key ? 'selected' : ''} key={key} onClick={() => { setOperationTab(key); setNotice(''); }}>{label}</button>
            ))}
          </div>
        )}
        {page === 'inventory' && (
          <div className="tabs app-section-tabs" role="tablist" aria-label="Inventory views">
            {(isStaff ? [["stock", "Current Stock"], ["history", "History"]] : [["stock", "Current Stock"], ["history", "History"], ["summary", "Smart Summary"], ["audit", "Stock Audit"]]).map(([key, label]) => (
              <button type="button" role="tab" aria-selected={inventoryTab === key} className={inventoryTab === key ? 'selected' : ''} key={key} onClick={() => { setInventoryTab(key); setNotice(''); }}>{label}</button>
            ))}
          </div>
        )}

        {notice && (
          <div className="notice">
            <span>{notice}</span>
            <button onClick={() => setNotice('')}>×</button>
          </div>
        )}

        {loading ? (
          <section className="panel">Loading…</section>
        ) : (
          <>
            {/* DASHBOARD */}

            {page === 'dashboard' && (
              <div className="dashboard-grid">
                <section className="welcome-card wide">
                  <div>
                    <span className="eyebrow">SHIV HARDWARE · INVENTORY</span>
                    <h2>Your stock, at a glance</h2>
                    <p>Track products, stock movement and low inventory in one place.</p>
                  </div>
                  <div className="welcome-actions">
                    <button type="button" onClick={() => { setOperationTab('in'); setPage('operations'); }}>＋ Add stock</button>
                    <button type="button" className="welcome-secondary" onClick={() => { setInventoryTab('stock'); setPage('inventory'); }}>View inventory <span>→</span></button>
                  </div>
                </section>
                {[
                  ['Products', productList.length],
                  ['Available Qty', totalAvailable],
                  ['Stock In Records', data.entries.length],
                  ['Stock Out Records', data.outs.length],
                ].map(([label, value]) => (
                  <article className="stat-card" key={label}>
                    <span>{label}</span>
                    <strong>{value}</strong>
                  </article>
                ))}

                <section className="panel wide">
                  <div className="panel-heading">
                    <h2>Low Stock</h2>
                    <span className="muted">
                      Available quantity 5 or less
                    </span>
                  </div>

                  <StockTable
                    showPrice={!isStaff}
                    onQuickIn={isStaff ? undefined : quickStockIn}
                    onQuickOut={quickStockOut}
                    rows={stock.filter((item) => {
                      const threshold = num(item.minBoxes) > 0 ? num(item.minBoxes) : 5;
                      return item.available > 0 && item.available <= threshold;
                    })}
                  />
                </section>
              </div>
            )}

            {/* STOCK IN */}
            {page === 'operations' && operationTab === 'bulk' && (
              <section className="panel bulk-import-panel">
                <div className="panel-heading">
                  <div>
                    <h2>Bulk Stock Upload</h2>
                    <p className="muted">Excel se ek saath kai stock-in entries jodein.</p>
                  </div>
                  <button type="button" className="primary" onClick={downloadBulkTemplate}>
                    Download blank Excel
                  </button>
                </div>

                <div className="bulk-upload-card">
                  <div className="bulk-upload-icon">↑</div>
                  <div className="bulk-upload-copy">
                    <strong>Bhari hui Excel file upload karein</strong>
                    <span>Sirf us template ko upload karein jisme “Stock In” tab ho.</span>
                  </div>
                  <label className="primary bulk-file-label">
                    Choose Excel file
                    <input
                      type="file"
                      accept=".xlsx,.xls"
                      onChange={importBulkStock}
                      disabled={busy}
                    />
                  </label>
                </div>

                <div className="bulk-import-help">
                  <strong>File mein kya bharein?</strong>
                  <p><b>Product</b> zaroori hai. Boxes aur Partial PCS dono blank/0 hon toh product ki details Product Master mein save hongi, quantity = 0 ka alert aayega, aur Stock/History entry nahi banegi. Partial receipt ke liye <b>Partial PCS</b> bharein.</p>
                  <p><b>Open Box</b> mein Yes/No likhein. Partial PCS ke liye Open Box Yes hona chahiye. Naye product ke liye khaali ka matlab Off; existing product ke liye khaali chhodne par purani setting bani rahegi.</p>
                  <p>Naye Product, Party, Category aur Unit upload ke saath master list mein jud jayenge. Product select karne par saved category, party, unit, PCS/Box aur rate Stock In/Out mein bharenge. Ek bhi row mein galti hogi toh file save nahi hogi; pehle galti theek karke phir upload karein.</p>
                </div>

                {pendingBulkImport && (
                  <div className="v-bulk-preview">
                    <div className="panel-heading">
                      <h3>Upload Preview — Confirm Before Save</h3>
                      <span className="muted">{pendingBulkImport.entries.length} stock rows</span>
                    </div>
                    <div className="v-summary-strip" style={{ marginTop: 10 }}>
                      <div><span>Stock Entries</span><strong>{pendingBulkImport.entries.length}</strong></div>
                      <div><span>Zero-Qty Items</span><strong>{pendingBulkImport.zeroQtyProducts.length}</strong></div>
                      <div><span>New Products</span><strong>{pendingBulkImport.newProductsCount}</strong></div>
                      <div><span>New Parties</span><strong>{pendingBulkImport.newSuppliersCount}</strong></div>
                    </div>
                    {pendingBulkImport.entries.length > 0 && (
                      <div className="table-scroll">
                        <table className="v-compact-table">
                          <thead>
                            <tr><th>Product</th><th>Party</th><th>Box</th><th>PCS/Box</th><th>Rate</th></tr>
                          </thead>
                          <tbody>
                            {pendingBulkImport.entries.slice(0, 5).map((row, idx) => (
                              <tr key={`${row.id}-${idx}`}>
                                <td>{row.product}</td>
                                <td>{row.supplier || '—'}</td>
                                <td className="v-num">{row.boxes}</td>
                                <td className="v-num">{row.pcs}</td>
                                <td className="v-num">{money(row.price)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        {pendingBulkImport.entries.length > 5 && (
                          <p className="muted">...and {pendingBulkImport.entries.length - 5} more rows</p>
                        )}
                      </div>
                    )}
                    <div className="v-summary-actions" style={{ marginTop: 10 }}>
                      <button type="button" className="primary" onClick={confirmBulkImport} disabled={busy}>
                        {busy ? 'Saving…' : 'Confirm & Save'}
                      </button>
                      <button type="button" className="history-delete-btn" onClick={() => setPendingBulkImport(null)} disabled={busy}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {bulkImportSummary && <div className="bulk-import-result">{bulkImportSummary}</div>}
                {bulkImportZeroQty.length > 0 && (
                  <div className="bulk-import-zero-qty" role="status">
                    <strong>Is Excel upload mein quantity = 0 — details Product Master mein save hue; Stock aur History mein entry nahi bani:</strong>
                    <ul>{bulkImportZeroQty.map((item) => <li key={item.product}>{item.product} — Uploaded quantity = {item.quantity}</li>)}</ul>
                  </div>
                )}
                {bulkImportIssues.length > 0 && (
                  <div className="bulk-import-errors">
                    <strong>In rows ko theek karke dobara upload karein:</strong>
                    <ul>{bulkImportIssues.map((issue, index) => <li key={`${index}-${issue}`}>{issue}</li>)}</ul>
                  </div>
                )}
              </section>
            )}

            {page === 'operations' && operationTab === 'in' && (
              <section className="panel ops-compact-panel">
                <h2>Add Stock In</h2>
                <form className="form-grid" onSubmit={addIn}>
                  <label>
                    Product
                    <input
                      list="product-options"
                      value={form.product}
                      onChange={(event) => selectProductForStockIn(event.target.value)}
                      placeholder="Product name"
                      required
                    />
                    <datalist id="product-options">
                      {productList.map((item) => (
                        <option key={item.id} value={item.name} />
                      ))}
                    </datalist>
                  </label>

                  <label className="price-toggle stock-in-openbox-toggle">
                    <input
                      type="checkbox"
                      checked={form.openBoxAllowed}
                      onChange={(event) => setForm({ ...form, openBoxAllowed: event.target.checked })}
                      disabled={busy}
                    />
                    Allow Open Box for this product
                  </label>
                  
<label>
  Category
  <input
    type="text"
    list="stock-in-category-options"
    placeholder="Type category name..."
    value={form.category}
    onChange={(event) =>
      setForm({
        ...form,
        category: event.target.value,
      })
    }
  />

  <datalist id="stock-in-category-options">
    {[...new Set(data.categories)]
      .sort()
      .map((item) => (
        <option key={item} value={item} />
      ))}
  </datalist>
</label>

                  <label>
                    PCS / Box
                    <input
                      type="number"
                      min="1"
                      value={form.pcs}
                      onChange={(event) => setForm({ ...form, pcs: event.target.value })}
                      required
                    />
                  </label>

                  <label>
                    Unit
                    <select
                      value={form.unit}
                      onChange={(event) => setForm({ ...form, unit: event.target.value })}
                    >
                      {data.units.map((item) => (
                        <option key={item} value={item}>{item}</option>
                      ))}
                    </select>
                  </label>

                  <label>
                    Price / PCS (₹)
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={form.price}
                      onChange={(event) => setForm({ ...form, price: event.target.value })}
                    />
                  </label>

                  <label>
                    Box
                    <input
                      type="number"
                      min="0"
                      value={form.boxes}
                      onChange={(event) => setForm({ ...form, boxes: event.target.value })}
                    />
                  </label>

                  {form.openBoxAllowed && <label>
                    Loose / Partial Box PCS
                    <input type="number" min="0" max={Math.max(0, num(form.pcs) - 1)} step="1" value={form.partialPcs} onChange={(event) => setForm({ ...form, partialPcs: event.target.value })} placeholder={`0–${Math.max(0, num(form.pcs) - 1)} PCS`} />
                    <small>Udaharan: {form.pcs || 15} PCS/Box ke carton mein se 8 PCS aaye toh yahan 8 likhein.</small>
                  </label>}

                  <label>
                    Party
                    <input
                      type="text"
                      list="stock-in-party-options"
                      placeholder="Type party name..."
                      value={form.supplier}
                      onChange={(event) => setForm({ ...form, supplier: event.target.value })}
                    />
                    <datalist id="stock-in-party-options">
                      {[...new Set(data.suppliers)].sort().map((item) => (
                        <option key={item} value={item} />
                      ))}
                    </datalist>
                  </label>

                  <button type="submit" disabled={busy}>
                    {busy ? 'Saving…' : 'Save Stock In'}
                  </button>
                </form>
              </section>
            )}

            {/* STOCK OUT */}

            {page === 'operations' && operationTab === 'out' && (
              <section className="panel ops-compact-panel">
                <h2>Stock Out</h2>

                <form className="form-grid" onSubmit={addOut}>
                  <label>
                    Product
                    <input
                      type="text"
                      list="stock-out-product-options"
                      placeholder="Type product name..."
                      value={out.product}
                          onChange={(event) => selectProductForStockOut(event.target.value)}
                      required
                    />
                    <datalist id="stock-out-product-options">
                      {[...new Set(
                        stock
                          .filter((item) => item.availablePcs > 0 && (item.available > 0 || productList.some((product) => product.name === item.product && product.openBoxAllowed)))
                          .map((item) => item.product)
                      )].sort().map((item) => (
                        <option key={item} value={item} />
                      ))}
                    </datalist>
                  </label>

                  {out.product && (
                    <div className="product-auto-details" aria-live="polite">
                      <span><small>Category</small><b>{outProductDetails.category || '—'}</b></span>
                      <span><small>Party</small><b>{outProductDetails.supplier || '—'}</b></span>
                      <span><small>PCS / Box</small><b>{outProductDetails.pcsPerBox || '—'}</b></span>
                      <span><small>Rate / PCS</small><b>{money(outProductDetails.price)}</b></span>
                      {out.product && <span><small>Available</small><b>{availableForOut} {out.mode === 'open-box' ? 'PCS' : 'Box'}</b></span>}
                    </div>
                  )}

                  {outAvailableParties.length > 1 && (
                    <label>
                      Party / Supplier
                      <select value={out.supplier} onChange={(event) => setOut({ ...out, supplier: event.target.value, stockKey: '', boxes: '' })}>
                        <option value="">All parties</option>
                        {outAvailableParties.map((party) => <option key={party} value={party}>{party}</option>)}
                      </select>
                    </label>
                  )}

                  {openBoxAllowed && (
                    <label>
                      Stock-out type
                      <select value={out.mode} onChange={(event) => {
                        const mode = event.target.value;
                        setOut({ ...out, mode, stockKey: mode === 'open-box' && outStockCandidates.length === 1 ? outStockCandidates[0].key : '', boxes: '' });
                      }}>
                        <option value="boxes">Full boxes</option>
                        <option value="open-box">Open Box (loose PCS)</option>
                      </select>
                    </label>
                  )}

                  {out.mode === 'open-box' && outStockCandidates.length > 1 && (
                    <label>
                      Stock lot / Party
                      <select value={out.stockKey} onChange={(event) => setOut({ ...out, stockKey: event.target.value, boxes: '' })} required>
                        <option value="">Select stock lot</option>
                        {outStockCandidates.map((item) => <option key={item.key} value={item.key}>{item.supplier || 'No party'} · {item.pcsPerBox} PCS/Box · {item.availablePcs} PCS available</option>)}
                      </select>
                    </label>
                  )}

                  
<label>
  Staff Name
  <input
    type="text"
    list="stock-out-staff-options"
    placeholder="Type staff name..."
    value={out.staffName}
    onChange={(event) =>
      setOut({
        ...out,
        staffName: event.target.value,
      })
    }
  />

  <datalist id="stock-out-staff-options">
    {[...new Set(
      data.outs
        .map((item) => item.staffName)
        .filter(Boolean)
    )]
      .sort()
      .map((item) => (
        <option key={item} value={item} />
      ))}
  </datalist>
</label>

                  <label>
                    {out.mode === 'open-box' ? 'Available Pieces' : 'Available Boxes'}
                    <div className="readonly">
                      {availableForOut}
                    </div>
                  </label>

                  <label>
                    {out.mode === 'open-box' ? 'Pieces to issue' : 'Boxes to issue'}
                    <input
                      type="number"
                      min="1"
                      step="1"
                      max={availableForOut}
                      value={out.boxes}
                      onChange={(event) =>
                        setOut({
                          ...out,
                          boxes: event.target.value,
                        })
                      }
                      required
                    />
                  </label>

                  <label>
                    Note
                    <input
                      value={out.note}
                      onChange={(event) =>
                        setOut({
                          ...out,
                          note: event.target.value,
                        })
                      }
                    />
                  </label>

                  <button disabled={busy}>
                    {busy ? 'Saving…' : 'Save Stock Out'}
                  </button>
                </form>
              </section>
            )}

            {/* CURRENT STOCK */}

            {page === 'inventory' && inventoryTab === 'stock' && (
              <section className="panel">
                <div className="panel-heading">
                  <h2>Current Stock</h2>
                  <span className="muted">
                    {filteredStock.length} records
                  </span>
                </div>

                <div className="filters">
                  <input
                    placeholder="Search product, category, party…"
                    value={search}
                    onChange={(event) =>
                      setSearch(event.target.value)
                    }
                  />

                  <select
                    value={categoryFilter}
                    onChange={(event) =>
                      setCategoryFilter(event.target.value)
                    }
                  >
                    <option value="all">All Categories</option>
                    {data.categories.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>

                  <select
                    value={supplierFilter}
                    onChange={(event) =>
                      setSupplierFilter(event.target.value)
                    }
                  >
                    <option value="all">All Parties</option>
                    {data.suppliers.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>

                  <select
                    value={sortBy}
                    onChange={(event) =>
                      setSortBy(event.target.value)
                    }
                  >
                    <option value="name-asc">Name A–Z</option>
                    <option value="name-desc">Name Z–A</option>
                    <option value="qty-high">Qty High–Low</option>
                    <option value="qty-low">Qty Low–High</option>
                    <option value="price-high">Price High–Low</option>
                    <option value="price-low">Price Low–High</option>
                  </select>
                </div>

                <StockTable
                    onQuickIn={isStaff ? undefined : quickStockIn}
                    onQuickOut={quickStockOut}
  rows={filteredStock}
  showParty={true}
  showPrice={!isStaff}
/>
              </section>
            )}

            {/* HISTORY */}

            {page === 'inventory' && inventoryTab === 'history' && (() => {
              const isIn = historyTab === 'in';
              const activeRows = isIn ? filteredHistoryEntries : filteredHistoryOuts;
              const visibleRows = activeRows.slice(0, historyLimit);
              const remainingCount = Math.max(0, activeRows.length - visibleRows.length);

              return (
                <section className="panel v-history-panel">
                  <div className="history-header">
                    <div>
                      <h2>Stock History</h2>
                      <p className="muted">
                        Compact ledger view — search, filter ya card tap karke details dekhein.
                      </p>
                    </div>

                    <div className="history-search">
                      <span>🔍</span>
                      <input
                        type="text"
                        placeholder="Search product, staff, party, note..."
                        value={historySearch}
                        onChange={(event) => {
                          setHistorySearch(event.target.value);
                          setHistoryLimit(20);
                        }}
                      />
                      {historySearch && (
                        <button
                          type="button"
                          className="history-search-clear"
                          onClick={() => {
                            setHistorySearch('');
                            setHistoryLimit(20);
                          }}
                          title="Clear search"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Quick Date Chips */}
                  <div className="v-chip-row" role="group" aria-label="Quick date filter">
                    {[
                      ['today', 'Today'],
                      ['7d', '7 Days'],
                      ['month', 'This Month'],
                      ['all', 'All Records'],
                    ].map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        className={`v-chip ${historyQuickRange === key ? 'active' : ''}`}
                        onClick={() => applyHistoryQuickRange(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="history-date-filter">
                    <label>
                      From Date
                      <input
                        type="date"
                        value={historyFromDate}
                        onChange={(event) => {
                          setHistoryFromDate(event.target.value);
                          setHistoryQuickRange('custom');
                          setHistoryLimit(20);
                        }}
                      />
                    </label>

                    <label>
                      To Date
                      <input
                        type="date"
                        value={historyToDate}
                        onChange={(event) => {
                          setHistoryToDate(event.target.value);
                          setHistoryQuickRange('custom');
                          setHistoryLimit(20);
                        }}
                      />
                    </label>

                    {(historyFromDate || historyToDate) && (
                      <button
                        type="button"
                        className="history-clear-date"
                        onClick={() => applyHistoryQuickRange('all')}
                      >
                        Clear Date
                      </button>
                    )}
                  </div>

                  {/* Stock In / Stock Out Switch Tabs */}
                  <div className="v-switch-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isIn}
                      className={`v-switch-tab ${isIn ? 'active' : ''}`}
                      onClick={() => {
                        setHistoryTab('in');
                        setHistoryLimit(20);
                        setExpandedHistoryId(null);
                      }}
                    >
                      ↓ Stock In <span className="v-count-badge">{filteredHistoryEntries.length}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={!isIn}
                      className={`v-switch-tab ${!isIn ? 'active' : ''}`}
                      onClick={() => {
                        setHistoryTab('out');
                        setHistoryLimit(20);
                        setExpandedHistoryId(null);
                      }}
                    >
                      ↑ Stock Out <span className="v-count-badge">{filteredHistoryOuts.length}</span>
                    </button>
                  </div>

                  {/* Summary Strip */}
                  {isIn ? (
                    <div className="v-summary-strip">
                      <div><span>Entries</span><strong>{historySummaryIn.count}</strong></div>
                      <div><span>Total Boxes</span><strong>{historySummaryIn.totalBoxes}</strong></div>
                      <div><span>Total Units</span><strong>{historySummaryIn.totalUnits}</strong></div>
                      <div><span>Total Value</span><strong>{money(historySummaryIn.totalValue)}</strong></div>
                    </div>
                  ) : (
                    <div className="v-summary-strip">
                      <div><span>Entries</span><strong>{historySummaryOut.count}</strong></div>
                      <div><span>Full Boxes Out</span><strong>{historySummaryOut.totalBoxes}</strong></div>
                      <div><span>Open Box PCS</span><strong>{historySummaryOut.totalOpenPcs}</strong></div>
                    </div>
                  )}

                  {activeRows.length === 0 ? (
                    <p className="empty-state">Is filter ke liye koi history record nahi mila.</p>
                  ) : isIn ? (
                    <>
                      {/* Desktop Compact Table (Stock In) */}
                      <div className="table-scroll desktop-only-table">
                        <table className="v-compact-table">
                          <thead>
                            <tr>
                              <th>Date</th>
                              <th>Product</th>
                              <th>Party / Category</th>
                              <th>Quantity</th>
                              <th>Rate</th>
                              <th>Actions</th>
                            </tr>
                          </thead>
                          <tbody>
                            {visibleRows.map((item) => {
                              const totalUnits = num(item.pcs) * num(item.boxes) + num(item.partialPcs);
                              return (
                                <tr key={item.id}>
                                  <td className="v-nowrap">{formatDate(item.createdAt)}</td>
                                  <td>
                                    <div className="v-cell-main">{item.product}</div>
                                    <div className="v-cell-sub">{item.pcs} {item.unit || 'PCS'} / box</div>
                                  </td>
                                  <td>
                                    <div className="v-cell-main">{item.supplier || '—'}</div>
                                    <div className="v-cell-sub">{item.category || 'Uncategorized'}</div>
                                  </td>
                                  <td className="v-num">
                                    <strong>{item.boxes} Box</strong>
                                    {num(item.partialPcs) > 0 && <div className="v-cell-sub">+{item.partialPcs} partial</div>}
                                    <div className="v-cell-sub">{totalUnits} {item.unit || 'PCS'}</div>
                                  </td>
                                  <td className="v-num">{money(item.price)}</td>
                                  <td className="v-actions-cell">
                                    {!isStaff && <button type="button" className="history-edit-btn" onClick={() => startEditStockIn(item)}>✏️ Edit</button>}
                                    {!isStaff && <button type="button" className="history-delete-btn" onClick={() => deleteEntry(item)}>🗑</button>}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>

                      {/* Mobile Expandable Cards (Stock In) */}
                      <div className="mobile-only-cards v-card-list">
                        {visibleRows.map((item) => {
                          const totalUnits = num(item.pcs) * num(item.boxes) + num(item.partialPcs);
                          const isOpen = expandedHistoryId === `in-${item.id}`;
                          return (
                            <div key={item.id} className={`v-hist-card ${isOpen ? 'open' : ''}`}>
                              <button
                                type="button"
                                className="v-hist-card-head"
                                onClick={() => setExpandedHistoryId(isOpen ? null : `in-${item.id}`)}
                              >
                                <div className="v-hist-card-left">
                                  <span className="v-hist-title">{item.product}</span>
                                  <span className="v-hist-meta">
                                    {formatDate(item.createdAt)} · {item.supplier || 'No party'}
                                  </span>
                                </div>
                                <div className="v-hist-card-right">
                                  <span className="v-qty-pill in">+{item.boxes} Box</span>
                                  <span className="v-hist-price">{money(item.price)}</span>
                                </div>
                              </button>
                              {isOpen && (
                                <div className="v-hist-card-body">
                                  <div className="v-expand-grid">
                                    <div><span>Category</span><strong>{item.category || '—'}</strong></div>
                                    <div><span>Packing</span><strong>{item.pcs} {item.unit || 'PCS'}/box</strong></div>
                                    <div><span>Total Units</span><strong>{totalUnits} {item.unit || 'PCS'}</strong></div>
                                    {num(item.partialPcs) > 0 && (
                                      <div><span>Partial PCS</span><strong>{item.partialPcs}</strong></div>
                                    )}
                                    {item.note && (
                                      <div className="v-span-full"><span>Note</span><strong>{item.note}</strong></div>
                                    )}
                                  </div>
                                  <div className="v-card-actions">
                                    {!isStaff && <button type="button" className="history-edit-btn" onClick={() => startEditStockIn(item)}>✏️ Edit</button>}
                                    {!isStaff && <button type="button" className="history-delete-btn" onClick={() => deleteEntry(item)}>🗑 Delete</button>}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <>
                      {/* Desktop Compact Table (Stock Out) */}
                      <div className="table-scroll desktop-only-table">
                        <table className="v-compact-table">
                          <thead>
                            <tr>
                              <th>Date</th>
                              <th>Product</th>
                              <th>Party / Staff</th>
                              <th>Quantity</th>
                              <th>Note</th>
                              <th>Actions</th>
                            </tr>
                          </thead>
                          <tbody>
                            {visibleRows.map((item) => {
                              const isOpenBox = item.mode === 'open-box';
                              return (
                                <tr key={item.id}>
                                  <td className="v-nowrap">{formatDate(item.createdAt)}</td>
                                  <td>
                                    <div className="v-cell-main">{item.product}</div>
                                    <div className="v-cell-sub">{isOpenBox ? 'Open Box' : 'Full Box'}</div>
                                  </td>
                                  <td>
                                    <div className="v-cell-main">{item.supplier || '—'}</div>
                                    <div className="v-cell-sub">Staff: {item.staffName || '—'}</div>
                                  </td>
                                  <td className="v-num">
                                    <span className={`v-qty-pill ${isOpenBox ? 'open' : 'out'}`}>
                                      {isOpenBox ? `${num(item.quantityPcs ?? item.boxes)} PCS` : `${item.boxes} Box`}
                                    </span>
                                  </td>
                                  <td className="v-note-cell">{item.note || '—'}</td>
                                  <td className="v-actions-cell">
                                    {!isStaff && <button type="button" className="history-edit-btn" onClick={() => startEditStockOut(item)}>✏️ Edit</button>}
                                    {!isStaff && <button type="button" className="history-delete-btn" onClick={() => deleteOut(item)}>🗑</button>}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>

                      {/* Mobile Expandable Cards (Stock Out) */}
                      <div className="mobile-only-cards v-card-list">
                        {visibleRows.map((item) => {
                          const isOpenBox = item.mode === 'open-box';
                          const isOpen = expandedHistoryId === `out-${item.id}`;
                          return (
                            <div key={item.id} className={`v-hist-card ${isOpen ? 'open' : ''}`}>
                              <button
                                type="button"
                                className="v-hist-card-head"
                                onClick={() => setExpandedHistoryId(isOpen ? null : `out-${item.id}`)}
                              >
                                <div className="v-hist-card-left">
                                  <span className="v-hist-title">{item.product}</span>
                                  <span className="v-hist-meta">
                                    {formatDate(item.createdAt)} · {item.staffName || item.supplier || 'Staff —'}
                                  </span>
                                </div>
                                <div className="v-hist-card-right">
                                  <span className={`v-qty-pill ${isOpenBox ? 'open' : 'out'}`}>
                                    {isOpenBox ? `-${num(item.quantityPcs ?? item.boxes)} PCS` : `-${item.boxes} Box`}
                                  </span>
                                  <span className="v-hist-price">{isOpenBox ? 'Open Box' : 'Full Box'}</span>
                                </div>
                              </button>
                              {isOpen && (
                                <div className="v-hist-card-body">
                                  <div className="v-expand-grid">
                                    <div><span>Type</span><strong>{isOpenBox ? 'Open Box' : 'Full Box'}</strong></div>
                                    <div><span>Party</span><strong>{item.supplier || '—'}</strong></div>
                                    <div><span>Staff</span><strong>{item.staffName || '—'}</strong></div>
                                    {item.note && (
                                      <div className="v-span-full"><span>Note</span><strong>{item.note}</strong></div>
                                    )}
                                  </div>
                                  <div className="v-card-actions">
                                    {!isStaff && <button type="button" className="history-edit-btn" onClick={() => startEditStockOut(item)}>✏️ Edit</button>}
                                    {!isStaff && <button type="button" className="history-delete-btn" onClick={() => deleteOut(item)}>🗑 Delete</button>}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </>
                  )}

                  {/* Load More Footer */}
                  {activeRows.length > 0 && (
                    <div className="v-load-more-bar">
                      <span className="muted">
                        Showing {visibleRows.length} of {activeRows.length} records
                      </span>
                      {remainingCount > 0 && (
                        <button
                          type="button"
                          className="v-load-more-btn"
                          onClick={() => setHistoryLimit((prev) => prev + 20)}
                        >
                          Load More ({Math.min(20, remainingCount)} more)
                        </button>
                      )}
                    </div>
                  )}
                </section>
              );
            })()}

            {/* PHYSICAL STOCK AUDIT */}
            {!isStaff && page === 'inventory' && inventoryTab === 'audit' && (() => {
              const q = auditSearch.trim().toLowerCase();
              const auditRows = stock.filter((item) => {
                if (!q) return true;
                return [item.product, item.category, item.supplier].filter(Boolean).join(' ').toLowerCase().includes(q);
              });
              return (
                <section className="panel">
                  <div className="panel-heading">
                    <div>
                      <h2>Physical Stock Audit</h2>
                      <p className="muted">Godown me gina hua actual Box dalein — difference (+ / −) turant dikhega aur 1 click me adjust hoga.</p>
                    </div>
                    <span className="muted">{auditRows.length} items</span>
                  </div>
                  <div className="filters v-master-filters">
                    <input
                      type="text"
                      placeholder="Search product, category, party…"
                      value={auditSearch}
                      onChange={(e) => setAuditSearch(e.target.value)}
                    />
                  </div>
                  <div className="table-scroll">
                    <table className="v-compact-table">
                      <thead>
                        <tr>
                          <th>Product</th>
                          <th>System Boxes</th>
                          <th>Actual Counted</th>
                          <th>Difference</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditRows.map((item) => {
                          const raw = auditCounts[item.key];
                          const hasVal = raw !== undefined && raw !== '';
                          const counted = hasVal ? Math.max(0, Math.floor(num(raw))) : null;
                          const diff = hasVal ? counted - item.available : null;
                          return (
                            <tr key={item.key}>
                              <td>
                                <div className="v-cell-main">{item.product}</div>
                                <div className="v-cell-sub">{item.category || '—'} · {item.supplier || 'No party'}</div>
                              </td>
                              <td className="v-num"><strong>{item.available} Box</strong></td>
                              <td>
                                <input
                                  type="number"
                                  min="0"
                                  step="1"
                                  className="v-minbox-input"
                                  placeholder="Count"
                                  value={raw ?? ''}
                                  onChange={(e) => setAuditCounts((prev) => ({ ...prev, [item.key]: e.target.value }))}
                                />
                              </td>
                              <td>
                                {diff === null ? (
                                  <span className="muted">—</span>
                                ) : diff === 0 ? (
                                  <span className="v-stock-badge ok">Match</span>
                                ) : (
                                  <span className={`v-stock-badge ${diff > 0 ? 'ok' : 'low'}`}>
                                    {diff > 0 ? `+${diff} Extra` : `${diff} Short`}
                                  </span>
                                )}
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="v-quick-btn in"
                                  disabled={busy || diff === null || diff === 0}
                                  onClick={() => applyAuditAdjustment(item, counted)}
                                >
                                  Adjust
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                        {!auditRows.length && <tr><td colSpan="5" className="empty">Koi stock item nahi mila.</td></tr>}
                      </tbody>
                    </table>
                  </div>
                </section>
              );
            })()}

            {/* PRODUCT MASTER */}

            {page === 'masters' && (
              <>
                <section className="panel">
                  <h2>Add New Product</h2>
                  <p className="muted">
                    Product, category aur price ek hi form mein add karein.
                  </p>

                  <form
                    className="form-grid"
                    onSubmit={addProduct}
                  >
                    <label>
                      Product Name
                      <input
                        value={productDraft.name}
                        onChange={(event) =>
                          setProductDraft({
                            ...productDraft,
                            name: event.target.value,
                          })
                        }
                        placeholder="Product name"
                        required
                      />
                    </label>

                    <label>
                      Existing Category
                      <select
                        value={productDraft.category}
                        onChange={(event) =>
                          setProductDraft({
                            ...productDraft,
                            category: event.target.value,
                            newCategory: '',
                          })
                        }
                      >
                        <option value="">Select category</option>
                        {data.categories.map((item) => (
                          <option key={item} value={item}>
                            {item}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label>
                      Or Add New Category
                      <input
                        value={productDraft.newCategory}
                        onChange={(event) =>
                          setProductDraft({
                            ...productDraft,
                            newCategory: event.target.value,
                          })
                        }
                        placeholder="New category"
                      />
                    </label>

                    <label>
                      Default Price (₹)
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={productDraft.price}
                        onChange={(event) =>
                          setProductDraft({
                            ...productDraft,
                            price: event.target.value,
                          })
                        }
                        placeholder="0.00"
                      />
                    </label>

                    <label className="price-toggle">
                      <input
                        type="checkbox"
                        checked={productDraft.openBoxAllowed}
                        onChange={(event) => setProductDraft({ ...productDraft, openBoxAllowed: event.target.checked })}
                      />
                      Allow Open Box stock-out for this product
                    </label>

                    <button disabled={busy}>
                      {busy ? 'Saving…' : 'Add Product'}
                    </button>
                  </form>
                </section>

                <section className="panel">
  <div className="panel-heading">
    <div>
      <h2>Product List</h2>
      <span className="muted">
        {productList.length} products
      </span>
    </div>

    <button
  type="button"
  className="list-toggle-btn"
  onClick={() =>
    setShowProductList((previous) => !previous)
  }
>
      {showProductList ? 'Hide Product List' : 'Show Product List'}
    </button>
  </div>

  {showProductList && (() => {
    const q = masterSearch.trim().toLowerCase();
    const filteredProducts = productList.filter((item) => {
      if (masterCategory !== 'all' && (item.category || '') !== masterCategory) return false;
      if (!q) return true;
      return [item.name, item.category, item.supplier, item.unit]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
    return (
    <>
    <div className="filters v-master-filters">
      <input
        type="text"
        placeholder="Search product, party, unit…"
        value={masterSearch}
        onChange={(event) => setMasterSearch(event.target.value)}
      />
      <select
        value={masterCategory}
        onChange={(event) => setMasterCategory(event.target.value)}
      >
        <option value="all">All Categories</option>
        {data.categories.map((cat) => (
          <option key={cat} value={cat}>{cat}</option>
        ))}
      </select>
      <span className="muted">{filteredProducts.length} / {productList.length} products</span>
    </div>
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th>Category</th>
            <th>Party</th>
            <th>Unit</th>
            <th>PCS / Box</th>
            <th>Default Price</th>
            <th>Min Box Alert</th>
            <th>Open Box permission</th>
            <th></th>
          </tr>
        </thead>

        <tbody>
          {filteredProducts.map((item) => (
            <tr key={item.id}>
              <td>{item.name}</td>
              <td>{item.category || '—'}</td>
              <td>{item.supplier || '—'}</td>
              <td>{item.unit || 'PCS'}</td>
              <td>{item.pcsPerBox || '—'}</td>
              <td>{money(item.price)}</td>
              <td>
                <input
                  type="number"
                  min="0"
                  step="1"
                  className="v-minbox-input"
                  defaultValue={item.minBoxes || ''}
                  placeholder="Auto"
                  onBlur={(event) => {
                    const nextVal = Math.max(0, Math.floor(num(event.target.value)));
                    if (nextVal !== num(item.minBoxes)) setProductMinBoxes(item, nextVal);
                  }}
                  disabled={busy}
                />
              </td>
              <td>
                <label className="price-toggle">
                  <input type="checkbox" checked={item.openBoxAllowed} onChange={(event) => setProductOpenBoxPermission(item, event.target.checked)} disabled={busy} />
                  {item.openBoxAllowed ? 'Allowed' : 'Off'}
                </label>
              </td>
              <td>
                <button
                  type="button"
                  className="danger"
                  onClick={() => deleteProduct(item)}
                >
                  Delete
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    </>
    );
  })()}
</section>

                <section className="panel">
                  <div className="panel-heading">
                    <div>
                      <h2>Open Box Products</h2>
                      <span className="muted">Only these products can be issued as loose pieces ({openBoxProducts.length})</span>
                    </div>
                    <button type="button" className="list-toggle-btn" onClick={() => setShowOpenBoxList((previous) => !previous)}>
                      {showOpenBoxList ? 'Hide list' : 'Show list'}
                    </button>
                  </div>
                  {showOpenBoxList && (openBoxProducts.length ? (
                    <div className="category-list">
                      {openBoxProducts.map((item) => <span className="category-pill" key={item.id}>{item.name}</span>)}
                    </div>
                  ) : <p className="empty-state">Abhi kisi product ke liye Open Box permission on nahi hai. Product List mein permission on karein.</p>)}
                </section>

                <div className="master-grid">
  {[
    ['categories', 'Categories'],
    ['suppliers', 'Suppliers / Parties'],
    ['units', 'Units'],
  ].map(([type, title]) => (
    <section
      className="panel master-card"
      key={type}
    >
      <div className="panel-heading">
        <h2>{title}</h2>

        <button
  type="button"
  className="list-toggle-btn"
  onClick={() =>
    setShowMasterLists((previous) => ({
      ...previous,
      [type]: !previous[type],
    }))
  }
>
          {showMasterLists[type]
            ? `Hide ${title}`
            : `Show ${title}`}
        </button>
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          addMaster(type);
        }}
      >
        <input
          placeholder={`New ${title}`}
          value={master[type]}
          onChange={(event) =>
            setMaster({
              ...master,
              [type]: event.target.value,
            })
          }
        />

        <button disabled={busy}>
          Add
        </button>
      </form>

      {showMasterLists[type] && (
        <ul>
          {data[type].map((item) => (
            <li key={item}>
              <span>{item}</span>

              <button
                type="button"
                className="danger"
                onClick={() =>
                  deleteMaster(type, item)
                }
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  ))}
</div>
              </>
            )}

            {/* PDF REPORTS */}

            {page === 'backup' && (
              <section className="panel backup-panel">
                <div className="panel-heading">
                  <div>
                    <h2>Backup & Restore</h2>
                    <p className="muted">Poora stock data safe rakhne ya backup se wapas lane ke liye.</p>
                  </div>
                </div>

                <div className="backup-grid">
                  <article className="backup-card">
                    <span className="backup-step">1</span>
                    <h3>Download full backup</h3>
                    <p>Is file mein Stock In, Stock Out, products, parties, categories aur units sab honge.</p>
                    <button type="button" className="primary" onClick={downloadBackup} disabled={backupBusy}>
                      {backupBusy ? 'Please wait…' : 'Download Backup'}
                    </button>
                    <p className="muted v-backup-badge">
                      {lastBackupAt ? `Last backup: ${formatDate(lastBackupAt)}` : 'Is device se abhi tak backup download nahi hua.'}
                    </p>
                  </article>

                  <article className="backup-card">
                    <span className="backup-step">2</span>
                    <h3>Restore backup file</h3>
                    <p>Sirf Shiv Hardware ki JSON backup file chunein. Restore se pehle wala data safety copy mein rakha jayega.</p>
                    <label className="primary backup-file-label">
                      {backupBusy ? 'Please wait…' : 'Choose Backup File'}
                      <input type="file" accept=".json,application/json" onChange={restoreBackup} disabled={backupBusy} />
                    </label>
                  </article>
                </div>

                {undoRestoreAvailable && (
                  <div className="backup-undo">
                    <span>Restore se pehle wala data abhi safety copy mein hai.</span>
                    <button type="button" className="secondary" onClick={undoLastRestore} disabled={backupBusy}>Undo last restore</button>
                  </div>
                )}

                {backupNotice && <div className="backup-notice">{backupNotice}</div>}
                <div className="backup-warning">
                  Backup file ko phone/PC ke saath Google Drive mein bhi rakhein. Restore karte waqt app ka data replace hoga; restore se pehle app khud purane data ki ek safety copy rakhega.
                </div>
              </section>
            )}

            {page === 'inventory' && inventoryTab === 'summary' && (
              <>
                <section className="panel smart-summary-panel">
                  <div className="panel-heading">
                    <div>
                      <h2>Smart Stock Analysis</h2>
                      <p className="muted">Product movement, minimum stock aur target ke hisaab se suggested order.</p>
                    </div>
                    <label>Monthly report
                      <input type="month" value={reportMonth} onChange={(event) => setReportMonth(event.target.value)} />
                    </label>
                  </div>

                  <div className="analysis-controls">
                    <label>Average usage period
                      <select value={lookbackMonths} onChange={(event) => setLookbackMonths(Number(event.target.value))}>
                        <option value={3}>Previous 3 complete months</option>
                        <option value={6}>Previous 6 complete months</option>
                        <option value={12}>Previous 12 complete months</option>
                      </select>
                    </label>
                    <label>Target stock coverage
                      <select value={targetMonths} onChange={(event) => setTargetMonths(Number(event.target.value))}>
                        {[1, 2, 3, 4, 6, 9, 12].map((month) => <option key={month} value={month}>{month} month{month > 1 ? 's' : ''}</option>)}
                      </select>
                    </label>
                    <label>Minimum safety buffer
                      <select value={minimumMonths} onChange={(event) => setMinimumMonths(Number(event.target.value))}>
                        {[0, 0.5, 1, 1.5, 2].map((month) => <option key={month} value={month}>{month} month{month === 1 ? '' : 's'}</option>)}
                      </select>
                    </label>
                  </div>

                  <div className="analysis-cards">
                    <article className="analysis-card"><span>Stock Out · {reportMonth}</span><strong>{smartAnalysis.monthlyOutPcs.toLocaleString('en-IN')} PCS</strong><small>Open Box pieces included</small></article>
                    <article className="analysis-card"><span>Products to order</span><strong>{smartAnalysis.productsToOrder}</strong><small>Below target stock</small></article>
                    <article className="analysis-card"><span>Suggested order total</span><strong>{smartAnalysis.recommendedOrderPcs.toLocaleString('en-IN')} PCS</strong><small>Across all products</small></article>
                    <article className="analysis-card"><span>Stock In · {reportMonth}</span><strong>{smartAnalysis.monthlyInPcs.toLocaleString('en-IN')} PCS</strong><small>Open Box and full boxes</small></article>
                  </div>

                  <div className="analysis-grid">
                    <section className="analysis-subpanel">
                      <h3>Monthly movement</h3>
                      <p className="muted">PCS in and out, including Open Box issues.</p>
                      <div className="analysis-legend"><span><i className="legend-in" /> Stock In</span><span><i className="legend-out" /> Stock Out</span></div>
                      <div className="analysis-chart">
                        {smartAnalysis.trend.map((item) => (
                          <div className="chart-month" key={item.month} title={`${item.month}: ${item.stockOutPcs} PCS out, ${item.stockInPcs} PCS in`}>
                            <div className="chart-bars"><span className="chart-bar chart-bar-in" style={{ height: `${Math.max(4, (item.stockInPcs / Math.max(1, ...smartAnalysis.trend.map((point) => point.stockInPcs))) * 100)}%` }} /><span className="chart-bar chart-bar-out" style={{ height: `${item.barHeight}%` }} /></div>
                            <small>{item.label}</small>
                          </div>
                        ))}
                      </div>
                    </section>
                    <section className="analysis-subpanel">
                      <h3>Fast-moving products</h3>
                      {smartAnalysis.fastMoving.length ? (
                        <ol className="fast-moving-list">
                          {smartAnalysis.fastMoving.map((item) => <li key={item.id}><span>{item.name}</span><b>{Math.ceil(item.averageMonthlyUse).toLocaleString('en-IN')} PCS/mo</b></li>)}
                        </ol>
                      ) : <p className="empty-state">Pichhle complete months mein Stock Out data nahi mila.</p>}
                      <p className="analysis-note">Average pichhle {smartAnalysis.historyMonths} poore mahino ke Stock Out se hai. Naye product mein pehle available history ke mahine use hote hain. Target = average monthly usage × target months. Minimum = average × safety buffer. Order = target stock − available stock.</p>
                      <p className="analysis-note">Yeh app ke movement data par based calculation hai. Stock Out ko usage maana gaya hai; app isse sale ya profit nahi maanta.</p>
                    </section>
                  </div>
                </section>

                <section className="panel">
                  {(() => {
                    const orderItems = smartAnalysis.rows.filter((item) => num(item.recommendedOrderPcs) > 0);
                    const visibleSummaryRows = smartAnalysis.rows.filter((item) => {
                      if (summaryFilter === 'needs-order') return num(item.recommendedOrderPcs) > 0;
                      if (summaryFilter === 'healthy') return item.status === 'Healthy';
                      return true;
                    });
                    const buildOrderText = () => {
                      const bySupplier = new Map();
                      for (const item of orderItems) {
                        const prod = productList.find((p) => p.name === item.name);
                        const sup = prod?.supplier || 'General';
                        if (!bySupplier.has(sup)) bySupplier.set(sup, []);
                        bySupplier.get(sup).push(item);
                      }
                      const lines = [`*Shiv Hardware — Order List* (${formatDate(new Date().toISOString())})`];
                      for (const [sup, items] of bySupplier.entries()) {
                        lines.push('', `*${sup}*`);
                        items.forEach((item, idx) => {
                          lines.push(`${idx + 1}. ${item.name} — *${Math.ceil(num(item.recommendedOrderPcs))} PCS* (Avail: ${num(item.availablePcs)})`);
                        });
                      }
                      return lines.join('\n');
                    };
                    const sendWhatsAppOrder = () => {
                      if (!orderItems.length) return;
                      window.open(`https://wa.me/?text=${encodeURIComponent(buildOrderText())}`, '_blank', 'noopener,noreferrer');
                    };
                    const copyOrderList = async () => {
                      if (!orderItems.length) return;
                      try {
                        await navigator.clipboard.writeText(buildOrderText());
                        setNotice(`Order list (${orderItems.length} items) copy ho gayi hai!`);
                      } catch {
                        setNotice('Copy nahi ho saka — WhatsApp button use karein.');
                      }
                    };
                    return (
                      <>
                        <div className="panel-heading">
                          <div>
                            <h2>Product-wise order plan</h2>
                            <p className="muted">Har product ke liye on-hand, minimum aur suggested order quantity.</p>
                          </div>
                          <span className="muted">{smartAnalysis.noRecentUsage} products with no recent usage</span>
                        </div>

                        <div className="v-summary-toolbar">
                          <div className="v-chip-row" style={{ margin: 0 }}>
                            {[
                              ['all', `All (${smartAnalysis.rows.length})`],
                              ['needs-order', `Needs Order (${orderItems.length})`],
                              ['healthy', 'Healthy'],
                            ].map(([key, label]) => (
                              <button
                                key={key}
                                type="button"
                                className={`v-chip ${summaryFilter === key ? 'active' : ''}`}
                                onClick={() => setSummaryFilter(key)}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                          {orderItems.length > 0 && (
                            <div className="v-summary-actions">
                              <button type="button" className="v-quick-btn in" onClick={copyOrderList}>
                                Copy List
                              </button>
                              <button type="button" className="v-wa-btn" onClick={sendWhatsAppOrder}>
                                WhatsApp Order ({orderItems.length})
                              </button>
                            </div>
                          )}
                        </div>

                        {/* Desktop Table */}
                        <div className="table-scroll desktop-only-table">
                          <table>
                            <thead><tr><th>Product</th><th>Category</th><th>Stock Out this month</th><th>Avg. usage / month</th><th>History used</th><th>Available PCS</th><th>Minimum PCS</th><th>Target stock</th><th>Suggested order</th><th>Status</th></tr></thead>
                            <tbody>
                              {visibleSummaryRows.map((item) => (
                                <tr key={item.id}>
                                  <td>{item.name}</td><td>{item.category || '—'}</td><td>{item.monthUsePcs.toLocaleString('en-IN')} PCS</td><td>{Math.ceil(item.averageMonthlyUse).toLocaleString('en-IN')} PCS</td><td>{item.effectiveMonths ? `${item.effectiveMonths}/${smartAnalysis.historyMonths} mo` : 'No recent use'}</td><td>{item.availablePcs.toLocaleString('en-IN')} PCS</td><td>{item.minimumStockPcs.toLocaleString('en-IN')} PCS</td><td>{item.targetStockPcs.toLocaleString('en-IN')} PCS · {smartAnalysis.targetMonths} mo</td><td><b>{item.recommendedOrderPcs.toLocaleString('en-IN')} PCS</b></td><td><span className={`analysis-status ${item.status === 'Healthy' ? 'healthy' : item.status === 'No recent usage' ? 'no-usage' : 'needs-order'}`}>{item.status}</span></td>
                                </tr>
                              ))}
                              {!visibleSummaryRows.length && <tr><td colSpan="10" className="empty">Is filter me koi product nahi hai.</td></tr>}
                            </tbody>
                          </table>
                        </div>

                        {/* Mobile Expandable Order Cards */}
                        <div className="mobile-only-cards v-card-list">
                          {visibleSummaryRows.map((item) => {
                            const isOpen = expandedSummaryId === item.id;
                            const needsOrder = num(item.recommendedOrderPcs) > 0;
                            return (
                              <div key={item.id} className={`v-hist-card ${isOpen ? 'open' : ''}`}>
                                <button
                                  type="button"
                                  className="v-hist-card-head"
                                  onClick={() => setExpandedSummaryId(isOpen ? null : item.id)}
                                >
                                  <div className="v-hist-card-left">
                                    <span className="v-hist-title">{item.name}</span>
                                    <span className="v-hist-meta">{item.category || '—'} · Avail: {num(item.availablePcs)} PCS</span>
                                  </div>
                                  <div className="v-hist-card-right">
                                    <span className={`v-stock-badge ${needsOrder ? 'low' : 'ok'}`}>
                                      {needsOrder ? `Order ${Math.ceil(num(item.recommendedOrderPcs))}` : item.status}
                                    </span>
                                  </div>
                                </button>
                                {isOpen && (
                                  <div className="v-hist-card-body">
                                    <div className="v-expand-grid">
                                      <div><span>Out This Month</span><strong>{item.monthUsePcs.toLocaleString('en-IN')} PCS</strong></div>
                                      <div><span>Avg / Month</span><strong>{Math.ceil(item.averageMonthlyUse).toLocaleString('en-IN')} PCS</strong></div>
                                      <div><span>Minimum PCS</span><strong>{item.minimumStockPcs.toLocaleString('en-IN')} PCS</strong></div>
                                      <div><span>Target Stock</span><strong>{item.targetStockPcs.toLocaleString('en-IN')} PCS</strong></div>
                                      <div><span>History Used</span><strong>{item.effectiveMonths ? `${item.effectiveMonths}/${smartAnalysis.historyMonths} mo` : 'No recent use'}</strong></div>
                                      <div><span>Status</span><strong>{item.status}</strong></div>
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                          {!visibleSummaryRows.length && <p className="empty-state">Is filter me koi product nahi hai.</p>}
                        </div>
                      </>
                    );
                  })()}
                </section>
              </>
            )}

            {page === 'reports' && (
              <section className="panel">
                <div className="panel-heading">
                  <h2>Stock Report</h2>
                  <span className="muted">
                    PDF / Print
                  </span>
                </div>

                <div className="filters">
                  <select
                    value={pdfCategory}
                    onChange={(event) =>
                      setPdfCategory(event.target.value)
                    }
                  >
                    <option value="all">All Categories</option>
                    {data.categories.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>

                  <select
                    value={pdfSupplier}
                    onChange={(event) =>
                      setPdfSupplier(event.target.value)
                    }
                  >
                    <option value="all">All Parties</option>
                    {data.suppliers.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="calculation">
                  <div>
                    <span>Report Items</span>
                    <strong>{pdfRows.length}</strong>
                  </div>

                  <div>
                    <span>Total Available Qty</span>
                    <strong>
                      {pdfRows.reduce(
                        (sum, item) => sum + item.available,
                        0
                      )}
                    </strong>
                  </div>
                </div>

                <div className="filters">
                  <label className="price-toggle">
                    <input
                      type="checkbox"
                      checked={showParty}
                      onChange={(event) =>
                        setShowParty(event.target.checked)
                      }
                    />
                    Show Party
                  </label>

                  <label className="price-toggle">
                    <input
                      type="checkbox"
                      checked={showPrice}
                      onChange={(event) =>
                        setShowPrice(event.target.checked)
                      }
                    />
                    Show Price
                  </label>

                  <label className="price-toggle">
                    <input
                      type="checkbox"
                      checked={pdfOnlyAvailable}
                      onChange={(event) =>
                        setPdfOnlyAvailable(event.target.checked)
                      }
                    />
                    Available stock only
                  </label>
                </div>

                <button
                  className="primary"
                  onClick={printReport}
                >
                  Export / Print PDF
                </button>
               <button
                  className="primary"
                  onClick={exportExcel}
                >
                  Export Excel
                </button>

               <div className="table-scroll">
  <StockTable
                    onQuickIn={quickStockIn}
                    onQuickOut={quickStockOut}
    rows={pdfRows}
    showPrice={showPrice}
  />
</div>
              </section>
            )}
          </>
        )}

        {page === 'reports' && (() => {
          const inRows = data.entries.filter((item) => {
            const d = localDateKey(item.createdAt);
            if (reportFromDate && d < reportFromDate) return false;
            if (reportToDate && d > reportToDate) return false;
            return true;
          });
          const outRows = data.outs.filter((item) => {
            const d = localDateKey(item.createdAt);
            if (reportFromDate && d < reportFromDate) return false;
            if (reportToDate && d > reportToDate) return false;
            return true;
          });
          const ledgerInBoxes = inRows.reduce((s, r) => s + num(r.boxes), 0);
          const ledgerInUnits = inRows.reduce((s, r) => s + num(r.pcs) * num(r.boxes) + num(r.partialPcs), 0);
          const ledgerInValue = inRows.reduce((s, r) => s + (num(r.pcs) * num(r.boxes) + num(r.partialPcs)) * num(r.price), 0);
          const ledgerOutBoxes = outRows.filter((r) => r.mode !== 'open-box').reduce((s, r) => s + num(r.boxes), 0);
          const ledgerOutOpenPcs = outRows.filter((r) => r.mode === 'open-box').reduce((s, r) => s + num(r.quantityPcs ?? r.boxes), 0);

          const partyMap = new Map();
          for (const item of stock) {
            const party = item.supplier || 'No Party';
            const cur = partyMap.get(party) || { party, products: 0, boxes: 0, pcs: 0, value: 0 };
            cur.products += 1;
            cur.boxes += num(item.available);
            cur.pcs += num(item.availablePcs);
            cur.value += num(item.availableAmount);
            partyMap.set(party, cur);
          }
          const partySummary = [...partyMap.values()].sort((a, b) => b.value - a.value);

          return (
            <>
              <section className="panel">
                <div className="panel-heading">
                  <h2>Date-range Stock In / Out Ledger</h2>
                  <span className="muted">{inRows.length + outRows.length} entries</span>
                </div>
                <div className="history-date-filter">
                  <label>
                    From Date
                    <input type="date" value={reportFromDate} onChange={(e) => setReportFromDate(e.target.value)} />
                  </label>
                  <label>
                    To Date
                    <input type="date" value={reportToDate} onChange={(e) => setReportToDate(e.target.value)} />
                  </label>
                  {(reportFromDate || reportToDate) && (
                    <button type="button" className="history-clear-date" onClick={() => { setReportFromDate(''); setReportToDate(''); }}>
                      Clear
                    </button>
                  )}
                </div>
                <div className="v-summary-strip">
                  <div><span>Stock In Entries</span><strong>{inRows.length}</strong></div>
                  <div><span>In Boxes / Units</span><strong>{ledgerInBoxes} / {ledgerInUnits}</strong></div>
                  <div><span>In Value</span><strong>{money(ledgerInValue)}</strong></div>
                  <div><span>Out Boxes</span><strong>{ledgerOutBoxes}</strong></div>
                  <div><span>Open Box Out PCS</span><strong>{ledgerOutOpenPcs}</strong></div>
                </div>
              </section>

              <section className="panel">
                <div className="panel-heading">
                  <h2>Supplier-wise Stock Value</h2>
                  <span className="muted">{partySummary.length} parties</span>
                </div>
                <div className="table-scroll">
                  <table className="v-compact-table">
                    <thead>
                      <tr>
                        <th>Party / Supplier</th>
                        <th>Items</th>
                        <th>Available Boxes</th>
                        <th>Available PCS</th>
                        <th>Stock Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {partySummary.map((row) => (
                        <tr key={row.party}>
                          <td className="v-cell-main">{row.party}</td>
                          <td className="v-num">{row.products}</td>
                          <td className="v-num">{row.boxes}</td>
                          <td className="v-num">{row.pcs.toLocaleString('en-IN')}</td>
                          <td className="v-num"><strong>{money(row.value)}</strong></td>
                        </tr>
                      ))}
                      {!partySummary.length && <tr><td colSpan="5" className="empty">Koi stock data nahi hai.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          );
        })()}

        {!isStaff && page === 'reports' && (() => {
          const nowMs = Date.now();
          const dayMs = 24 * 60 * 60 * 1000;
          const out60 = new Map();
          const lastOutByProduct = new Map();
          for (const o of data.outs) {
            const t = new Date(o.createdAt).getTime();
            const prod = o.product || '';
            if (!prod) continue;
            if (!Number.isNaN(t)) {
              const prev = lastOutByProduct.get(prod) || 0;
              if (t > prev) lastOutByProduct.set(prod, t);
              if (nowMs - t <= 60 * dayMs) {
                const qtyPcs = o.mode === 'open-box'
                  ? num(o.quantityPcs ?? o.boxes)
                  : num(o.boxes) * num(productList.find((p) => p.name === prod)?.pcsPerBox || 1);
                out60.set(prod, (out60.get(prod) || 0) + qtyPcs);
              }
            }
          }
          const fastMoving = [...out60.entries()]
            .map(([product, pcs]) => ({ product, pcs }))
            .sort((a, b) => b.pcs - a.pcs)
            .slice(0, 15);

          const deadStock = stock
            .filter((item) => {
              if (item.availablePcs <= 0) return false;
              const lastT = lastOutByProduct.get(item.product) || 0;
              return !lastT || (nowMs - lastT > 90 * dayMs);
            })
            .sort((a, b) => num(b.availableAmount) - num(a.availableAmount));
          const deadValue = deadStock.reduce((s, item) => s + num(item.availableAmount), 0);

          return (
            <>
              <section className="panel">
                <div className="panel-heading">
                  <h2>Fast-Moving Items (Last 60 Days)</h2>
                  <span className="muted">Top {fastMoving.length} products</span>
                </div>
                <div className="table-scroll">
                  <table className="v-compact-table">
                    <thead><tr><th>#</th><th>Product</th><th>Stock Out (60 Days)</th></tr></thead>
                    <tbody>
                      {fastMoving.map((row, idx) => (
                        <tr key={row.product}>
                          <td className="v-num">{idx + 1}</td>
                          <td className="v-cell-main">{row.product}</td>
                          <td className="v-num"><span className="v-qty-pill in">{row.pcs.toLocaleString('en-IN')} PCS</span></td>
                        </tr>
                      ))}
                      {!fastMoving.length && <tr><td colSpan="3" className="empty">Pichhle 60 din me koi Stock Out nahi hai.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="panel">
                <div className="panel-heading">
                  <div>
                    <h2>Dead Stock Alert (No Out in 90 Days)</h2>
                    <p className="muted">Locked Stock Value: <strong>{money(deadValue)}</strong></p>
                  </div>
                  <span className="muted">{deadStock.length} items</span>
                </div>
                <div className="table-scroll">
                  <table className="v-compact-table">
                    <thead><tr><th>Product</th><th>Party</th><th>Available</th><th>Locked Value</th></tr></thead>
                    <tbody>
                      {deadStock.map((item) => (
                        <tr key={item.key}>
                          <td className="v-cell-main">{item.product}</td>
                          <td>{item.supplier || '—'}</td>
                          <td className="v-num">{item.available} Box ({item.availablePcs} PCS)</td>
                          <td className="v-num"><span className="v-stock-badge low">{money(item.availableAmount)}</span></td>
                        </tr>
                      ))}
                      {!deadStock.length && <tr><td colSpan="4" className="empty">Koi dead stock nahi mila!</td></tr>}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          );
        })()}

        {/* PRINT-ONLY REPORT */}

        <section className="print-area">
          <h1>Shiv Hardware</h1>
          <h2>Current Stock Report</h2>

          <p>
            Date: {new Date().toLocaleDateString('en-IN')}
          </p>

          <p>
            Category:{' '}
            {pdfCategory === 'all' ? 'All' : pdfCategory}
          </p>

          {showParty && (
            <p>
              Party:{' '}
              {pdfSupplier === 'all' ? 'All' : pdfSupplier}
            </p>
          )}

          
<table>
  <thead>
    <tr>
      <th>Product</th>
      <th>Category</th>
      {showParty && <th>Supplier / Party</th>}
      <th>PCS / Box</th>
      <th>Box Quantity</th>
      <th>PCS Quantity</th>

      {showPrice && (
        <>
          <th>Rate / PCS</th>
          <th>Total Amount</th>
        </>
      )}
    </tr>
  </thead>

  <tbody>
    {pdfRows.map((item) => (
      <tr key={item.key}>
        <td>{item.product}</td>
        <td>{item.category || '—'}</td>
        {showParty && <td>{item.supplier || '—'}</td>}
        <td>{item.pcsPerBox}</td>
        <td>{item.available}</td>
        <td>{item.availablePcs}</td>

        {showPrice && (
          <>
            <td>{money(item.price)}</td>
            <td>{money(item.availableAmount)}</td>
          </>
        )}
      </tr>
    ))}
  </tbody>
</table>

          
<div className="report-totals">
  <p>
    Total Boxes:{' '}
    {pdfRows.reduce(
      (sum, item) => sum + item.available,
      0
    )}
  </p>

  <p>
    Total PCS:{' '}
    {pdfRows.reduce(
      (sum, item) => sum + item.availablePcs,
      0
    )}
  </p>

  {showPrice && (
    <p>
      Total Amount:{' '}
      {money(
        pdfRows.reduce(
          (sum, item) => sum + item.availableAmount,
          0
        )
      )}
    </p>
  )}
</div>
        </section>
                {/* EDIT STOCK IN MODAL */}
        {editingStockIn && (
          <div className="edit-modal-backdrop">
            <form
              className="edit-modal"
              onSubmit={saveEditedStockIn}
            >
              <div className="edit-modal-header">
                <div>
                  <h2>Edit Stock In</h2>
                  <p>Stock In record update karein</p>
                </div>

                <button
                  type="button"
                  className="edit-close"
                  onClick={() => setEditingStockIn(null)}
                >
                  ×
                </button>
              </div>

              <div className="edit-form-grid">

                <label>
                  Product
                  <input
                    value={editingStockIn.product}
                    onChange={(event) =>
                      setEditingStockIn({
                        ...editingStockIn,
                        product: event.target.value,
                      })
                    }
                    required
                  />
                </label>

                <label>
                  Category
                  <input
                    value={editingStockIn.category}
                    onChange={(event) =>
                      setEditingStockIn({
                        ...editingStockIn,
                        category: event.target.value,
                      })
                    }
                  />
                </label>

                <label>
                  Party / Supplier
                  <input
                    value={editingStockIn.supplier}
                    onChange={(event) =>
                      setEditingStockIn({
                        ...editingStockIn,
                        supplier: event.target.value,
                      })
                    }
                  />
                </label>

                <label>
                  Unit
                  <select
                    value={editingStockIn.unit}
                    onChange={(event) =>
                      setEditingStockIn({
                        ...editingStockIn,
                        unit: event.target.value,
                      })
                    }
                  >
                    {data.units.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  PCS / Box
                  <input
                    type="number"
                    min="1"
                    value={editingStockIn.pcs}
                    onChange={(event) =>
                      setEditingStockIn({
                        ...editingStockIn,
                        pcs: event.target.value,
                      })
                    }
                    required
                  />
                </label>

                <label>
                  Box Quantity
                  <input
                    type="number"
                    min="0"
                    value={editingStockIn.boxes}
                    onChange={(event) =>
                      setEditingStockIn({
                        ...editingStockIn,
                        boxes: event.target.value,
                      })
                    }
                  />
                </label>

                <label>
                  Loose / Partial PCS
                  <input type="number" min="0" step="1" value={editingStockIn.partialPcs || 0} onChange={(event) => setEditingStockIn({ ...editingStockIn, partialPcs: event.target.value })} />
                </label>

                <label>
                  Price / PCS (₹)
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={editingStockIn.price}
                    onChange={(event) =>
                      setEditingStockIn({
                        ...editingStockIn,
                        price: event.target.value,
                      })
                    }
                  />
                </label>

                <label>
                  Note
                  <input
                    value={editingStockIn.note}
                    onChange={(event) =>
                      setEditingStockIn({
                        ...editingStockIn,
                        note: event.target.value,
                      })
                    }
                  />
                </label>

              </div>

              <div className="edit-modal-actions">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setEditingStockIn(null)}
                >
                  Cancel
                </button>

                <button
                  type="submit"
                  className="edit-save-btn"
                  disabled={busy}
                >
                  {busy ? 'Saving…' : '✓ Save Changes'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* EDIT STOCK OUT MODAL */}
        {editingStockOut && (
          <div className="edit-modal-backdrop">
            <form
              className="edit-modal"
              onSubmit={saveEditedStockOut}
            >
              <div className="edit-modal-header">
                <div>
                  <h2>Edit Stock Out</h2>
                  <p>Stock Out record update karein</p>
                </div>

                <button
                  type="button"
                  className="edit-close"
                  onClick={() => setEditingStockOut(null)}
                >
                  ×
                </button>
              </div>

              <div className="edit-form-grid">

                <label>
                  Product
                  <input
                    value={editingStockOut.product}
                    readOnly={editingStockOut.mode === 'open-box'}
                    onChange={(event) =>
                      setEditingStockOut({
                        ...editingStockOut,
                        product: event.target.value,
                      })
                    }
                    required
                  />
                </label>

                <label>
                  Party / Supplier
                  <input
                    value={editingStockOut.supplier}
                    readOnly={editingStockOut.mode === 'open-box'}
                    onChange={(event) =>
                      setEditingStockOut({
                        ...editingStockOut,
                        supplier: event.target.value,
                      })
                    }
                  />
                </label>

                <label>
                  Staff Name
                  <input
                    value={editingStockOut.staffName}
                    onChange={(event) =>
                      setEditingStockOut({
                        ...editingStockOut,
                        staffName: event.target.value,
                      })
                    }
                  />
                </label>

                <label>
                  {editingStockOut.mode === 'open-box' ? 'Pieces (Open Box)' : 'Boxes'}
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={editingStockOut.boxes}
                    onChange={(event) =>
                      setEditingStockOut({
                        ...editingStockOut,
                        boxes: event.target.value,
                      })
                    }
                    required
                  />
                </label>

                <label className="edit-full-width">
                  Note
                  <input
                    value={editingStockOut.note}
                    onChange={(event) =>
                      setEditingStockOut({
                        ...editingStockOut,
                        note: event.target.value,
                      })
                    }
                  />
                </label>

              </div>

              <div className="edit-modal-actions">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setEditingStockOut(null)}
                >
                  Cancel
                </button>

                <button
                  type="submit"
                  className="edit-save-btn"
                  disabled={busy}
                >
                  {busy ? 'Saving…' : '✓ Save Changes'}
                </button>
              </div>
            </form>
          </div>
        )}
        {/* QUICK ADD MASTER MODAL */}
{quickAdd.type && (
  <div className="quick-modal-backdrop">
    <form
      className="quick-modal"
      onSubmit={addQuickMaster}
    >
      <h2>
        Add {
          quickAdd.type === 'products'
            ? 'Product'
            : quickAdd.type === 'categories'
            ? 'Category'
            : quickAdd.type === 'suppliers'
            ? 'Supplier / Party'
            : 'Unit'
        }
      </h2>

      <input
        autoFocus
        value={quickAdd.value}
        onChange={(e) =>
          setQuickAdd({
            ...quickAdd,
            value: e.target.value,
          })
        }
        placeholder="Naam enter karein"
        required
      />

      <div className="quick-modal-actions">
        <button
          type="button"
          onClick={() =>
            setQuickAdd({ type: '', value: '' })
          }
        >
          Cancel
        </button>

        <button type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Add'}
        </button>
      </div>
    </form>
  </div>
)}

        <footer>
          Shiv Hardware Stock Manager · Shared data sync
        </footer>
      </main>
    </div>
  );
}

// --------------------
// STOCK TABLE
// --------------------


  function StockTable({ rows, showParty = true, showPrice = true, onQuickIn, onQuickOut }) {
    const [stockCompactView, setStockCompactView] = useState(true);
    const [expandedStockKey, setExpandedStockKey] = useState(null);

    if (!rows.length) {
      return (
        <p className="empty-state">
          Koi record nahi hai.
        </p>
      );
    }

    return (
      <div className="v-stock-wrap">
        <div className="v-stock-toolbar">
          <span className="muted">{rows.length} items</span>
          <div className="v-view-toggle" role="group" aria-label="Stock table view">
            <button
              type="button"
              className={stockCompactView ? 'active' : ''}
              onClick={() => setStockCompactView(true)}
            >
              Compact View
            </button>
            <button
              type="button"
              className={!stockCompactView ? 'active' : ''}
              onClick={() => setStockCompactView(false)}
            >
              Full (14 cols)
            </button>
          </div>
        </div>

        {stockCompactView ? (
          <>
            {/* Desktop Compact Table */}
            <div className="table-scroll desktop-only-table">
              <table className="v-compact-table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>{showParty ? 'Category / Party' : 'Category'}</th>
                    <th>Available Stock</th>
                    <th>In / Out</th>
                    {showPrice && <th>Rate & Value</th>}
                    <th>Quick Action</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((item) => {
                    const isLow = num(item.minBoxes) > 0 ? item.available <= num(item.minBoxes) : item.available <= 2;
                    return (
                      <tr key={item.key}>
                        <td>
                          <div className="v-cell-main">{item.product}</div>
                          <div className="v-cell-sub">
                            {item.pcsPerBox} {item.unit || 'PCS'}/box
                            {item.openBoxAllowed ? ' · Open Box ON' : ''}
                          </div>
                        </td>
                        <td>
                          <div className="v-cell-main">{item.category || '—'}</div>
                          {showParty && <div className="v-cell-sub">{item.supplier || '—'}</div>}
                        </td>
                        <td className="v-num">
                          <span className={`v-stock-badge ${isLow ? 'low' : 'ok'}`}>
                            {item.available} Box{item.loosePcs > 0 ? ` + ${item.loosePcs} PCS` : ''}
                          </span>
                          <div className="v-cell-sub">{item.availablePcs} total {item.unit || 'PCS'}</div>
                        </td>
                        <td className="v-num">
                          <div className="v-cell-sub">In: {item.incoming}B ({item.incomingPcs})</div>
                          <div className="v-cell-sub">Out: {item.outgoing}B ({item.outgoingPcs})</div>
                        </td>
                        {showPrice && (
                          <td className="v-num">
                            <strong>{money(item.availableAmount)}</strong>
                            <div className="v-cell-sub">{money(item.price)} / {item.unit || 'PCS'}</div>
                          </td>
                        )}
                        <td className="v-actions-cell">
                          {onQuickIn && <button type="button" className="v-quick-btn in" onClick={() => onQuickIn(item)}>+ In</button>}
                          <button type="button" className="v-quick-btn out" onClick={() => onQuickOut && onQuickOut(item)}>− Out</button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Expandable Cards */}
            <div className="mobile-only-cards v-card-list">
              {rows.map((item) => {
                const isLow = num(item.minBoxes) > 0 ? item.available <= num(item.minBoxes) : item.available <= 2;
                const isOpen = expandedStockKey === item.key;
                return (
                  <div key={item.key} className={`v-hist-card ${isOpen ? 'open' : ''}`}>
                    <button
                      type="button"
                      className="v-hist-card-head"
                      onClick={() => setExpandedStockKey(isOpen ? null : item.key)}
                    >
                      <div className="v-hist-card-left">
                        <span className="v-hist-title">{item.product}</span>
                        <span className="v-hist-meta">
                          {item.category || '—'}{showParty && item.supplier ? ` · ${item.supplier}` : ''}
                        </span>
                      </div>
                      <div className="v-hist-card-right">
                        <span className={`v-stock-badge ${isLow ? 'low' : 'ok'}`}>
                          {item.available} Box{item.loosePcs > 0 ? ` + ${item.loosePcs}` : ''}
                        </span>
                        {showPrice && <span className="v-hist-price">{money(item.availableAmount)}</span>}
                      </div>
                    </button>
                    {isOpen && (
                      <div className="v-hist-card-body">
                        <div className="v-expand-grid">
                          <div><span>PCS / Box</span><strong>{item.pcsPerBox}</strong></div>
                          <div><span>Available PCS</span><strong>{item.availablePcs}</strong></div>
                          <div><span>In (Box / PCS)</span><strong>{item.incoming} / {item.incomingPcs}</strong></div>
                          <div><span>Out (Box / PCS)</span><strong>{item.outgoing} / {item.outgoingPcs}</strong></div>
                          <div><span>Loose PCS</span><strong>{item.loosePcs}</strong></div>
                          <div><span>Open Box</span><strong>{item.openBoxAllowed ? 'Allowed' : 'Off'}</strong></div>
                          {showPrice && <div><span>PCS Rate</span><strong>{money(item.price)}</strong></div>}
                        </div>
                        <div className="v-card-actions">
                          {onQuickIn && <button type="button" className="v-quick-btn in" onClick={() => onQuickIn(item)}>+ Stock In</button>}
                          <button type="button" className="v-quick-btn out" onClick={() => onQuickOut && onQuickOut(item)}>− Stock Out</button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Category</th>
                  {showParty && <th>Supplier / Party</th>}
                  <th>PCS / Box</th>
                  <th>In Boxes</th>
                  <th>In PCS</th>
                  <th>Out Boxes</th>
                  <th>Out PCS</th>
                  <th>Available Boxes</th>
                  <th>Loose PCS</th>
                  <th>Available PCS</th>
                  <th>Open Box</th>
                  {showPrice && <th>PCS Rate</th>}
                  {showPrice && <th>Available Amount</th>}
                </tr>
              </thead>

              <tbody>
                {rows.map((item) => (
                  <tr key={item.key}>
                    <td>{item.product}</td>
                    <td>{item.category || '—'}</td>
                    {showParty && (
                      <td>{item.supplier || '—'}</td>
                    )}
                    <td>{item.pcsPerBox}</td>
                    <td>{item.incoming}</td>
                    <td>{item.incomingPcs}</td>
                    <td>{item.outgoing}</td>
                    <td>{item.outgoingPcs}</td>
                    <td>{item.available}</td>
                    <td>{item.loosePcs}</td>
                    <td><b>{item.availablePcs}</b></td>
                    <td>{item.openBoxAllowed ? 'Allowed' : 'Off'}</td>
                    {showPrice && (
                      <td>{money(item.price)}</td>
                    )}
                    {showPrice && (
                      <td>{money(item.availableAmount)}</td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }
