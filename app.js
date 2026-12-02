// ── Supabase ─────────────────────────────────────────────────────────────────
const SUPA_URL = 'https://ssymcnbeyyjwngcvlsmi.supabase.co';
const SUPA_KEY = 'sb_publishable_eWzoC-GXEEc_HBJbCvdQLQ_nMurzb_T';
const _sb = window.supabase.createClient(SUPA_URL, SUPA_KEY);

// ── Data Layer ───────────────────────────────────────────────────────────────
// Storefront checkout writes to store_orders (anon insert only). Admins see those rows
// in the Orders list; only their status can be changed here.
const STORE_TO_ADMIN_STATUS = { awaiting_payment:'pending', paid:'confirmed', packed:'confirmed', shipped:'shipped', delivered:'delivered', cancelled:'archived', expired:'archived' };
const ADMIN_TO_STORE_STATUS = { pending:'awaiting_payment', confirmed:'paid', shipped:'shipped', delivered:'delivered', archived:'cancelled' };

function storeOrderToAdmin(r, idx) {
  const addr = [r.address1, r.address2, `${r.city}, ${r.state} ${r.zip}`].filter(Boolean).join(', ');
  return {
    id: -(idx + 1),                // negative so it never collides with legacy ids (nextId) or the orders table; real key is _store
    _store: r.id,
    _storeStatus: r.status,
    ref: r.order_number,
    type: 'customer',
    party: r.ship_name,
    date: (r.created_at || '').slice(0, 10),
    status: STORE_TO_ADMIN_STATUS[r.status] || 'pending',
    notes: `${addr} · Payment: ${r.payment_method} · Shipping $${fmt(r.shipping)}${r.customer_note ? ' · Note: ' + r.customer_note : ''}`,
    items: (r.items || []).map(i => ({ name: i.name, sku: i.sku, qty: Number(i.qty) || 0, price: Number(i.price) || 0 })),
  };
}

const DB = {
  _p: [], _t: [], _o: [], _so: [],
  products() { return this._p; },
  transactions() { return this._t; },
  orders() { return [...this._o, ...this._so]; },
  // Floor at 0 so the negative ids of storefront orders never produce a 0 (falsy) row id
  nextId(arr) { return Math.max(0, ...arr.map(x => x.id)) + 1; },

  async load() {
    const { data: { session } } = await _sb.auth.getSession();
    const [p, t, o, s] = await Promise.all([
      _sb.from('products').select('*').order('id'),
      _sb.from('transactions').select('*').order('id'),
      _sb.from('orders').select('*').order('id'),
      // Only admins can read store_orders (RLS); customers skip it
      session ? _sb.from('store_orders').select('*').order('created_at') : Promise.resolve({ data: [], error: null }),
    ]);
    if (p.error) throw p.error;
    if (t.error) throw t.error;
    if (o.error) throw o.error;
    if (s.error) throw s.error;
    // Only seed if ALL tables are empty (genuine first run, not data corruption)
    if (!p.data.length && !t.data.length && !o.data.length) {
      await _sb.from('products').insert(_P);
      await _sb.from('transactions').insert(_T);
      await _sb.from('orders').insert(_O);
      this._p = _P; this._t = _T; this._o = _O;
    } else {
      this._p = p.data || []; this._t = t.data || []; this._o = o.data || [];
    }
    // LC-#### rows are from an older system and are not shown (their items have no prices)
    this._so = (s.data || []).filter(r => !/^LC-/.test(r.order_number || '')).map(storeOrderToAdmin);
  },

  // Status-only update for a storefront order (admin UI cannot edit or delete these)
  _pushStoreStatus(storeId, status) {
    this._writes = this._writes.then(async () => {
      try {
        const { error } = await _sb.from('store_orders').update({ status }).eq('id', storeId);
        if (error) throw error;
        this._failed.delete('store_orders');
      } catch(e) {
        console.error('Supabase store_orders error:', e);
        this._failed.add('store_orders');
        alert(`Could not update a store order's status. It was NOT saved.\n\n${e.message || e}`);
      }
    });
  },

  // Writes run one at a time; _writes lets Sync wait for them, _failed tracks tables that didn't save.
  _writes: Promise.resolve(), _failed: new Set(),

  _push(table, newArr, oldArr) {
    const newIds = new Set(newArr.map(x => x.id));
    const removed = oldArr.filter(x => !newIds.has(x.id)).map(x => x.id);
    this._writes = this._writes.then(async () => {
      try {
        // supabase-js resolves with { error } instead of throwing, so check it explicitly
        if (newArr.length) {
          // defaultToNull:false lets new rows fall back to column defaults for fields the app doesn't send
          const { error } = await _sb.from(table).upsert(newArr, { onConflict: 'id', defaultToNull: false });
          if (error) throw error;
        }
        if (removed.length) {
          const { error } = await _sb.from(table).delete().in('id', removed);
          if (error) throw error;
        }
        this._failed.delete(table);
      } catch(e) {
        console.error(`Supabase ${table} error:`, e);
        this._failed.add(table);
        alert(`Could not save ${table} to the database. Your changes are NOT saved and will be lost on Sync.\n\n${e.message || e}`);
      }
    });
  },

  saveProducts(v)     { this._push('products',     v, this._p); this._p = v; },
  saveTransactions(v) { this._push('transactions', v, this._t); this._t = v; },
  saveOrders(v) {
    const legacy = v.filter(o => !o._store);
    const store  = v.filter(o => o._store);
    this._push('orders', legacy, this._o);
    this._o = legacy;
    for (const o of store) {
      // Only write when the admin-visible status was changed; unrelated saves must not rewrite store statuses
      if (o.status === STORE_TO_ADMIN_STATUS[o._storeStatus]) continue;
      const next = ADMIN_TO_STORE_STATUS[o.status];
      if (next) { this._pushStoreStatus(o._store, next); o._storeStatus = next; }
    }
    this._so = store;
  },
};

// ── Router ───────────────────────────────────────────────────────────────────
let currentView = 'dashboard';
const views = { dashboard, inventory, transactions, orders, settings };


function navigate(view) {
  currentView = view;
  document.querySelectorAll('#sidebar nav a').forEach(a => {
    a.classList.toggle('active', a.dataset.view === view);
  });
  const titles = { dashboard:'Dashboard', inventory:'Inventory', transactions:'Transactions', orders:'Orders', settings:'Settings' };
  document.getElementById('page-title').textContent = titles[view];
  closeMobileMenu();
  views[view]();
}

document.querySelectorAll('#sidebar nav a').forEach(a => {
  a.addEventListener('click', () => navigate(a.dataset.view));
});

function toggleMenu() {
  document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('overlay').classList.toggle('show');
}
function closeMobileMenu() {
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('overlay').classList.remove('show');
}
document.getElementById('overlay').addEventListener('click', closeMobileMenu);

// ── Helpers ──────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function fmt(n, d=2) { return Number(n).toFixed(d); }
const todayISO = () => new Date().toISOString().split('T')[0];
function fmtDate(d) { return d ? new Date(d+'T00:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'}) : '—'; }
function stockStatus(qty, reorder) {
  if (qty === 0) return ['Out of Stock','red'];
  if (qty <= reorder) return ['Low Stock','yellow'];
  return ['In Stock','green'];
}
function stockBarColor(qty, reorder) {
  if (qty === 0) return '#ef4444';
  if (qty <= reorder) return '#f59e0b';
  return '#10b981';
}
const _STATUS_BADGE = { pending:['Pending','yellow'], confirmed:['Confirmed','blue'], shipped:['Shipped','purple'], delivered:['Delivered','green'], cancelled:['Cancelled','red'], archived:['Archived','gray'] };
function orderStatusBadge(status) { return _STATUS_BADGE[status] || [status, 'gray']; }
function getOnOrderBySku() {
  const map = {};
  DB.orders().filter(o => o.type === 'supplier' && !['pending','delivered'].includes(o.status))
    .forEach(o => (o.items||[]).forEach(item => {
      map[item.sku] = (map[item.sku] || 0) + (item.qty || 0);
    }));
  return map;
}

// ── Brand logo ───────────────────────────────────────────────────────────────
// The mark's SVG is stored once in index.html (#logo-template); logoHTML() makes a sized copy for each spot.
const SIDEBAR_LOGO  = { wrap: 'background:#fff;border-radius:8px;padding:4px 4px;display:flex;align-items:center;flex-shrink:0', size: 'height:38px;width:auto', viewBox: '0 0 200 201', tx: -12, fill: '#000000' };
const LOGIN_LOGO    = { wrap: 'background:#1e293b;border-radius:8px;padding:4px 5px', size: 'height:32px;width:auto', viewBox: '0 0 200 201', tx: -32, fill: '#fff', headOnly: true };
const CUSTOMER_LOGO = { wrap: 'background:#fff;border-radius:8px;padding:4px;display:flex;align-items:center;justify-content:center;width:44px;height:44px', size: 'height:36px;width:36px', viewBox: '20 0 128 201', tx: -32, fill: '#000000' };

// headOnly keeps just the first subpath (the outline), which is how the login logo has always looked.
function logoHTML({ wrap, size, viewBox, tx, fill, headOnly = false }) {
  const svg = $('logo-template').content.querySelector('svg').cloneNode(true);
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('style', size);
  const g = svg.querySelector('g');
  g.setAttribute('transform', `translate(${tx},220) scale(0.1,-0.1)`);
  g.setAttribute('fill', fill);
  if (headOnly) {
    const paths = [...svg.querySelectorAll('path')];
    paths.slice(1).forEach(p => p.remove());
    paths[0].setAttribute('d', paths[0].getAttribute('d').slice(0, paths[0].getAttribute('d').indexOf('z') + 1));
  }
  return `<div style="${wrap}">${svg.outerHTML}</div>`;
}
$('sidebar-logo').outerHTML = logoHTML(SIDEBAR_LOGO);

// ── Offline indicator ────────────────────────────────────────────────────────
window.addEventListener('offline', () => { const b = document.getElementById('offline-banner'); if (b) b.style.display = 'block'; });
window.addEventListener('online',  () => { const b = document.getElementById('offline-banner'); if (b) b.style.display = 'none'; });

// ── CSV export ───────────────────────────────────────────────────────────────
function exportCSV(headers, rows, filename) {
  const escape = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [headers.map(escape).join(','), ...rows.map(r => r.map(escape).join(','))];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function setContent(html, actions='') {
  $('content').innerHTML = html;
  $('topbar-actions').innerHTML = actions;
}
function openModal(html) {
  $('modal-container').innerHTML = `<div class="modal-bg" id="modal-bg">${html}</div>`;
  $('modal-bg').addEventListener('click', e => { if (e.target === $('modal-bg')) closeModal(); });
}
function closeModal() { $('modal-container').innerHTML = ''; }

// Ascending/descending comparison for the sortable tables (dir is 1 or -1).
function cmp(av, bv, dir) {
  if (av < bv) return -dir;
  if (av > bv) return dir;
  return 0;
}

// Sortable column header; `handler` is the global sort function that takes the column key.
function sortTh(state, handler, label, col) {
  const active = state.col === col;
  const arrow = active ? (state.dir === 1 ? ' ▲' : ' ▼') : ' ⇅';
  return `<th style="cursor:pointer;user-select:none" onclick="${handler}('${col}')">${label}<span style="opacity:${active ? 1 : 0.3};font-size:10px">${arrow}</span></th>`;
}

// ── Dashboard ────────────────────────────────────────────────────────────────
let _dashFrom = '', _dashTo = '';
function dashFilter(from, to) { _dashFrom = from; _dashTo = to; dashboard(); }

function dashboard() {
  const products = DB.products();
  const transactions = DB.transactions();
  const orders = DB.orders();
  const today = todayISO();

  const totalProducts = products.length;
  const outOfStock = products.filter(p => p.qty === 0).length;
  const lowStock = products.filter(p => p.qty > 0 && p.qty <= p.reorder).length;
  const totalValue = products.reduce((s,p) => s + p.qty * p.cost, 0);

  const recentTx = [...transactions].sort((a,b) => b.date.localeCompare(a.date)).slice(0,5);
  const pendingOrders = orders.filter(o => o.status === 'pending').length;
  const shippedSupplier = orders.filter(o => o.type === 'supplier' && o.status === 'shipped');
  const shippedSupplierCount = shippedSupplier.length;
  const shippedSupplierValue = shippedSupplier.reduce((s,o) => s + o.items.reduce((si,i) => si + i.qty * i.price, 0), 0);

  // Revenue: total from delivered/shipped customer orders (optionally date-filtered)
  const completedCustomer = orders.filter(o => o.type === 'customer' && ['shipped','delivered'].includes(o.status)
    && (!_dashFrom || o.date >= _dashFrom) && (!_dashTo || o.date <= _dashTo));
  const revenue = completedCustomer.reduce((s,o) => s + o.items.reduce((si,i) => si + i.qty * i.price, 0), 0);

  // Outstanding: pending/confirmed customer orders not yet shipped
  const outstanding = orders.filter(o => o.type === 'customer' && ['pending','confirmed'].includes(o.status))
    .reduce((s,o) => s + o.items.reduce((si,i) => si + i.qty * i.price, 0), 0);

  // COGS: cost of items in completed customer orders (matched by SKU)
  const cogs = completedCustomer.reduce((s,o) => s + o.items.reduce((si,i) => {
    const p = products.find(x => x.sku === i.sku);
    return si + i.qty * (p?.cost || 0);
  }, 0), 0);
  const grossMargin = revenue - cogs;
  const marginPct = revenue > 0 ? (grossMargin / revenue * 100).toFixed(1) : '0.0';

  // Average order value
  const avgOrderValue = completedCustomer.length > 0 ? revenue / completedCustomer.length : 0;

  // Top selling products by units outgoing
  const unitsSold = {};
  completedCustomer.forEach(o => o.items.forEach(i => {
    if (!i.sku) return;
    unitsSold[i.sku] = unitsSold[i.sku] || { name: i.name, qty: 0 };
    unitsSold[i.sku].qty += i.qty;
  }));
  const topProducts = Object.entries(unitsSold).sort((a,b) => b[1].qty - a[1].qty).slice(0,5);
  const topRows = topProducts.map(([sku, d]) =>
    `<tr><td><strong>${esc(d.name)}</strong></td><td class="text-muted">${esc(sku)}</td><td>${d.qty} units</td></tr>`
  ).join('') || `<tr><td colspan="3"><div class="empty"><p>No sales data yet</p></div></td></tr>`;

  const txRows = recentTx.map(t => `
    <tr>
      <td>${fmtDate(t.date)}</td>
      <td>${esc(t.productName)}</td>
      <td><span class="badge ${t.type==='incoming'?'green':'red'}">${t.type==='incoming'?'▲ In':'▼ Out'}</span></td>
      <td>${t.qty}</td>
      <td class="text-muted">${esc(t.vendor||t.ref||'—')}</td>
    </tr>`).join('') || `<tr><td colspan="5"><div class="empty"><p>No transactions yet</p></div></td></tr>`;

  const unpricedItems = products.filter(p => !p.cost && !p.price).sort((a,b) => a.name.localeCompare(b.name));
  const unpricedRows = unpricedItems.map(p => `<tr>
    <td><strong>${esc(p.name)}</strong></td>
    <td class="text-muted">${esc(p.sku)}</td>
    <td><span class="badge yellow">Missing</span></td>
    <td><button class="btn btn-outline btn-sm" onclick="navigate('inventory')">Set Price</button></td>
  </tr>`).join('') || `<tr><td colspan="4"><div class="empty"><p>All products have cost & pricing ✓</p></div></td></tr>`;

  const alertItems = products.filter(p => p.qty <= p.reorder).sort((a,b) => a.qty - b.qty).slice(0,5);
  const alertRows = alertItems.map(p => {
    const [label, color] = stockStatus(p.qty, p.reorder);
    return `<tr>
      <td>${esc(p.name)}</td>
      <td>${esc(p.sku)}</td>
      <td><span class="badge ${color}">${label}</span></td>
      <td>${p.qty} / ${p.reorder}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="4"><div class="empty"><p>All items well stocked ✓</p></div></td></tr>`;

  setContent(`
    <div class="toolbar" style="margin-bottom:20px">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="font-size:13px;color:var(--text-muted)">Date range:</span>
        <input type="date" value="${_dashFrom}" onchange="dashFilter(this.value,$('dash-to').value)" id="dash-from" style="width:150px">
        <span style="color:var(--text-muted)">→</span>
        <input type="date" value="${_dashTo}" onchange="dashFilter($('dash-from').value,this.value)" id="dash-to" style="width:150px">
        ${_dashFrom||_dashTo ? `<button class="btn btn-outline btn-sm" onclick="dashFilter('','')">Clear</button>` : ''}
      </div>
    </div>
    <div class="stat-grid">
      <div class="stat-card primary"><div class="label">Total Products</div><div class="value">${totalProducts}</div></div>
      <div class="stat-card danger"><div class="label">Out of Stock</div><div class="value">${outOfStock}</div></div>
      <div class="stat-card warning"><div class="label">Low Stock</div><div class="value">${lowStock}</div></div>
      <div class="stat-card success"><div class="label">Inventory Value (Cost)</div><div class="value">$${fmt(totalValue)}</div></div>
      <div class="stat-card blue"><div class="label">Pending Orders</div><div class="value" style="color:#3b82f6">${pendingOrders}</div></div>
      <div class="stat-card" style="background:linear-gradient(135deg,#ecfdf5,#d1fae5)"><div class="label">Total Revenue</div><div class="value" style="color:#059669">$${fmt(revenue)}</div></div>
      <div class="stat-card" style="background:linear-gradient(135deg,#fffbeb,#fef3c7)"><div class="label">Outstanding Value</div><div class="value" style="color:#d97706">$${fmt(outstanding)}</div></div>
      <div class="stat-card" style="background:linear-gradient(135deg,#f0fdf4,#dcfce7)"><div class="label">Gross Margin</div><div class="value" style="color:#16a34a">$${fmt(grossMargin)} <span style="font-size:14px;font-weight:500">(${marginPct}%)</span></div></div>
      <div class="stat-card" style="background:linear-gradient(135deg,#f8faff,#eff6ff)"><div class="label">Avg Order Value</div><div class="value" style="color:#2563eb">$${fmt(avgOrderValue)}</div></div>
      <div class="stat-card" style="background:linear-gradient(135deg,#fdf4ff,#fae8ff)"><div class="label">Shipped Supplier Orders</div><div class="value" style="color:#9333ea">${shippedSupplierCount}</div></div>
      <div class="stat-card" style="background:linear-gradient(135deg,#fdf4ff,#fae8ff)"><div class="label">Shipped Supplier Value</div><div class="value" style="color:#9333ea">$${fmt(shippedSupplierValue)}</div></div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:20px">
      <div class="card">
        <div class="section-hdr"><h2>Top Selling Products</h2></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Product</th><th>SKU</th><th>Units Sold</th></tr></thead>
          <tbody>${topRows}</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="section-hdr"><h2>Unpriced Products</h2></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Product</th><th>SKU</th><th>Cost / Price</th><th></th></tr></thead>
          <tbody>${unpricedRows}</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="section-hdr"><h2>Stock Alerts</h2></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Product</th><th>SKU</th><th>Status</th><th>Qty / Min</th></tr></thead>
          <tbody>${alertRows}</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="section-hdr"><h2>Recent Transactions</h2></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Date</th><th>Product</th><th>Type</th><th>Qty</th><th>Ref</th></tr></thead>
          <tbody>${txRows}</tbody>
        </table></div>
      </div>
    </div>
  `);
}

// ── Inventory ────────────────────────────────────────────────────────────────
let _invSort = { col: 'name', dir: 1 };

function invSortBy(col) {
  if (_invSort.col === col) _invSort.dir *= -1;
  else _invSort = { col, dir: 1 };
  inventory(document.getElementById('inv-search')?.value || '');
}

function inventory(filter='') {
  let products = DB.products();
  if (filter) {
    const q = filter.toLowerCase();
    products = products.filter(p =>
      p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q) || p.category.toLowerCase().includes(q)
    );
  }

  const { col, dir } = _invSort;
  products.sort((a, b) => {
    let av, bv;
    if (col === 'name') { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
    else if (col === 'sku') { av = a.sku.toLowerCase(); bv = b.sku.toLowerCase(); }
    else if (col === 'qty') { av = a.qty; bv = b.qty; }
    else if (col === 'cost') { av = a.cost; bv = b.cost; }
    else if (col === 'price') { av = a.price; bv = b.price; }
    else if (col === 'fff') { av = a.fff_price; bv = b.fff_price; }
    else if (col === 'singles_us') { av = a.singles_price_us; bv = b.singles_price_us; }
    else if (col === 'kit') { av = a.kit_price; bv = b.kit_price; }
    else if (col === 'status') { av = stockStatus(a.qty, a.reorder)[0]; bv = stockStatus(b.qty, b.reorder)[0]; }
    else { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
    return cmp(av, bv, dir);
  });

  const th = (label, c) => sortTh(_invSort, 'invSortBy', label, c);

  const onOrderBySku = getOnOrderBySku();

  const rows = products.map(p => {
    const [label, color] = stockStatus(p.qty, p.reorder);
    const pct = Math.min(100, p.reorder > 0 ? (p.qty / (p.reorder * 3)) * 100 : 100);
    const barColor = stockBarColor(p.qty, p.reorder);
    const splitParts = [];
    if ((p.qty_john||0) > 0) splitParts.push(`J:${p.qty_john}`);
    if ((p.qty_ramon||0) > 0) splitParts.push(`R:${p.qty_ramon}`);
    const splitLabel = splitParts.length ? splitParts.join(' / ') : '—';
    const onOrder = onOrderBySku[p.sku] || 0;
    const ordLabel = onOrder > 0 ? `<span class="badge blue" style="font-size:11px">${onOrder} on order</span>` : '';
    return `<tr>
      <td><strong>${esc(p.name)}</strong></td>
      <td class="text-muted">${esc(p.sku)}</td>
      <td>
        <div style="display:flex;align-items:center;gap:8px">
          <strong>${p.qty}</strong>
          <div class="stock-bar"><div class="stock-bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
        </div>
        ${ordLabel}
      </td>
      <td class="text-muted" style="font-size:13px">${splitLabel}</td>
      <td><span class="badge ${color}">${label}</span></td>
      <td class="text-muted">$${fmt(p.cost)}</td>
      <td class="text-muted">${p.price > 0 ? '$'+fmt(p.price) : '—'}</td>
      <td class="text-muted">${p.fff_price > 0 ? '$'+fmt(p.fff_price) : '—'}</td>
      <td class="text-muted">${p.singles_price_us > 0 ? '$'+fmt(p.singles_price_us) : '—'}</td>
      <td class="text-muted">${p.kit_price > 0 ? '$'+fmt(p.kit_price) : '—'}</td>
      <td>
        <div style="display:flex;gap:6px">
          <button class="btn btn-outline btn-sm" onclick="txModal(${p.id},'incoming')">+ In</button>
          <button class="btn btn-outline btn-sm" onclick="txModal(${p.id},'outgoing')">- Out</button>
          <button class="btn btn-outline btn-sm" onclick="editProduct(${p.id})">✏️</button>
          <button class="btn btn-outline btn-sm" style="color:var(--danger)" onclick="deleteProduct(${p.id})">🗑</button>
        </div>
      </td>
    </tr>`;
  }).join('') || `<tr><td colspan="11"><div class="empty"><div class="icon">📦</div><p>No products found</p></div></td></tr>`;

  setContent(`
    <div class="toolbar">
      <div class="search"><input type="text" id="inv-search" placeholder="Search by name, SKU, or category…" value="${esc(filter)}" oninput="inventory(this.value)"></div>
      <button class="btn btn-outline" onclick="exportInventoryCSV()">⬇ Export CSV</button>
      <button class="btn btn-primary" onclick="addProduct()">+ Add Product</button>
    </div>
    <div class="card">
      <div class="table-wrap"><table>
        <thead><tr>${th('Name','name')}${th('SKU','sku')}${th('Qty / On Order','qty')}<th>John / Ramon</th>${th('Status','status')}${th('Avg Cost','cost')}${th('Price','price')}${th('F&F','fff')}${th('Singles (US)','singles_us')}${th('Kit Price','kit')}<th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>
  `);
}

function addProduct() {
  openModal(`<div class="modal">
    <h2>Add Product</h2>
    <div class="form-grid">
      <div class="form-group"><label>Name *</label><input id="f-name" placeholder="RETA10"></div>
      <div class="form-group"><label>SKU *</label><input id="f-sku" placeholder="RETA10"></div>
      <div class="form-group"><label>Category</label><input id="f-cat" placeholder="Peptides" value="Peptides"></div>
      <div class="form-group"><label>Unit</label><input id="f-unit" placeholder="vials" value="vials"></div>
      <div class="form-group"><label>Initial Qty (Total)</label><input id="f-qty" type="number" min="0" value="0"></div>
      <div class="form-group"><label>Reorder Level</label><input id="f-reorder" type="number" min="0" value="5"></div>
      <div class="form-group"><label>Avg Cost ($)</label><input id="f-cost" type="number" min="0" step="0.01" value="0"></div>
      <div class="form-group"><label>Price ($)</label><input id="f-price" type="number" min="0" step="0.01" value="0"></div>
      <div class="form-group"><label>F&amp;F Price ($)</label><input id="f-fff" type="number" min="0" step="0.01" value="0"></div>
      <div class="form-group"><label>Singles Price US ($)</label><input id="f-singles" type="number" min="0" step="0.01" value="0"></div>
      <div class="form-group"><label>Kit Price ($)</label><input id="f-kit" type="number" min="0" step="0.01" value="0"></div>
      <div class="form-group"><label>John Qty</label><input id="f-qjohn" type="number" min="0" value="0"></div>
      <div class="form-group"><label>Ramon Qty</label><input id="f-qramon" type="number" min="0" value="0"></div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-outline" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="saveProduct()">Save Product</button>
    </div>
  </div>`);
}

function editProduct(id) {
  const products = DB.products();
  const p = products.find(x => x.id === id);
  if (!p) return;
  openModal(`<div class="modal">
    <h2>Edit Product</h2>
    <div class="form-grid">
      <div class="form-group"><label>Name *</label><input id="f-name" value="${esc(p.name)}"></div>
      <div class="form-group"><label>SKU *</label><input id="f-sku" value="${esc(p.sku)}"></div>
      <div class="form-group"><label>Category</label><input id="f-cat" value="${esc(p.category)}"></div>
      <div class="form-group"><label>Unit</label><input id="f-unit" value="${esc(p.unit)}"></div>
      <div class="form-group"><label>Total Qty</label><input id="f-qty" type="number" min="0" value="${p.qty}"></div>
      <div class="form-group"><label>Reorder Level</label><input id="f-reorder" type="number" min="0" value="${p.reorder}"></div>
      <div class="form-group"><label>Avg Cost ($)</label><input id="f-cost" type="number" min="0" step="0.01" value="${p.cost}"></div>
      <div class="form-group"><label>Price ($)</label><input id="f-price" type="number" min="0" step="0.01" value="${p.price}"></div>
      <div class="form-group"><label>F&amp;F Price ($)</label><input id="f-fff" type="number" min="0" step="0.01" value="${p.fff_price||0}"></div>
      <div class="form-group"><label>Singles Price US ($)</label><input id="f-singles" type="number" min="0" step="0.01" value="${p.singles_price_us||0}"></div>
      <div class="form-group"><label>Kit Price ($)</label><input id="f-kit" type="number" min="0" step="0.01" value="${p.kit_price||0}"></div>
      <div class="form-group"><label>John Qty</label><input id="f-qjohn" type="number" min="0" value="${p.qty_john||0}"></div>
      <div class="form-group"><label>Ramon Qty</label><input id="f-qramon" type="number" min="0" value="${p.qty_ramon||0}"></div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-outline" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="saveProduct(${id})">Update Product</button>
    </div>
  </div>`);
}

function saveProduct(id) {
  const name = $('f-name').value.trim();
  const sku = $('f-sku').value.trim();
  if (!name || !sku) { alert('Name and SKU are required.'); return; }
  const products = DB.products();
  const qjohn = Math.max(0, parseInt($('f-qjohn').value) || 0);
  const qramon = Math.max(0, parseInt($('f-qramon').value) || 0);
  const existingP = id ? DB.products().find(x => x.id === id) : null;
  const p = {
    ...existingP, // keep database-only columns (e.g. published) the form doesn't edit
    id: id || DB.nextId(products),
    name, sku,
    category: $('f-cat').value.trim() || 'Peptides',
    unit: $('f-unit').value.trim() || 'vials',
    qty: Math.max(0, parseInt($('f-qty').value) || 0),
    reorder: Math.max(0, parseInt($('f-reorder').value) || 0),
    cost: parseFloat($('f-cost').value) || 0,
    price: parseFloat($('f-price').value) || 0,
    fff_price: parseFloat($('f-fff').value) || 0,
    singles_price_us: parseFloat($('f-singles').value) || 0,
    kit_price: parseFloat($('f-kit').value) || 0,
    qty_john: qjohn, qty_ramon: qramon,
    ord_john: existingP?.ord_john || 0, ord_ramon: existingP?.ord_ramon || 0,
  };
  if (id) {
    const i = products.findIndex(x => x.id === id);
    products[i] = p;
  } else {
    products.push(p);
  }
  DB.saveProducts(products);
  closeModal();
  inventory();
}

function deleteTx(id) {
  if (!confirm('Delete this transaction? The quantity change will be reversed.')) return;
  const txs = DB.transactions();
  const tx = txs.find(t => t.id === id);
  if (!tx) return;
  const products = DB.products();
  const p = products.find(x => x.id === tx.productId);
  if (p) {
    p.qty += tx.type === 'incoming' ? -tx.qty : tx.qty;
    DB.saveProducts(products);
  }
  DB.saveTransactions(txs.filter(t => t.id !== id));
  transactions();
}

function deleteProduct(id) {
  if (!confirm('Delete this product? This cannot be undone.')) return;
  DB.saveProducts(DB.products().filter(p => p.id !== id));
  inventory();
}

// ── Transactions ─────────────────────────────────────────────────────────────
function transactions(tab='all', filter='') {
  let txs = DB.transactions();
  if (tab !== 'all') txs = txs.filter(t => t.type === tab);
  if (filter) {
    const q = filter.toLowerCase();
    txs = txs.filter(t => t.productName.toLowerCase().includes(q) || (t.ref||'').toLowerCase().includes(q));
  }
  txs = [...txs].sort((a,b) => b.date.localeCompare(a.date) || b.id - a.id);

  const rows = txs.map(t => `<tr>
    <td>${fmtDate(t.date)}</td>
    <td>${esc(t.productName)}</td>
    <td><span class="badge ${t.type==='incoming'?'green':'red'}">${t.type==='incoming'?'▲ Incoming':'▼ Outgoing'}</span></td>
    <td><strong>${t.qty}</strong></td>
    <td class="text-muted">${esc(t.vendor||t.ref||'—')}</td>
    <td class="text-muted">${t.cost_each > 0 ? '$'+fmt(t.cost_each) : '—'}</td>
    <td class="text-muted">${t.shipping > 0 ? '$'+fmt(t.shipping) : '—'}</td>
    <td class="text-muted" style="max-width:160px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(t.note||'—')}</td>
    <td style="white-space:nowrap">
      <button class="btn btn-outline btn-sm" onclick="txModal(${t.productId},'${t.type}',${t.id})">✏️</button>
      <button class="btn btn-outline btn-sm" style="color:var(--danger)" onclick="deleteTx(${t.id})">🗑</button>
    </td>
  </tr>`).join('') || `<tr><td colspan="9"><div class="empty"><div class="icon">🔄</div><p>No transactions found</p></div></td></tr>`;

  setContent(`
    <div class="tabs">
      <div class="tab ${tab==='all'?'active':''}" onclick="transactions('all')">All</div>
      <div class="tab ${tab==='incoming'?'active':''}" onclick="transactions('incoming')">Incoming</div>
      <div class="tab ${tab==='outgoing'?'active':''}" onclick="transactions('outgoing')">Outgoing</div>
    </div>
    <div class="toolbar">
      <div class="search"><input type="text" placeholder="Search product or reference…" value="${esc(filter)}" oninput="transactions('${tab}',this.value)"></div>
      <button class="btn btn-success" onclick="txModal(null,'incoming')">+ Stock In</button>
      <button class="btn btn-danger" onclick="txModal(null,'outgoing')">- Stock Out</button>
    </div>
    <div class="card">
      <div class="table-wrap"><table>
        <thead><tr><th>Date</th><th>Product</th><th>Type</th><th>Qty</th><th>Vendor / Ref</th><th>Each</th><th>Shipping</th><th>Note</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>
  `);
}

function txModal(productId, type, txId=null) {
  const products = DB.products();
  const tx = txId ? DB.transactions().find(t => t.id === txId) : null;
  const selId = tx ? tx.productId : productId;
  const opts = products.map(p => `<option value="${p.id}" ${p.id===selId?'selected':''}>${esc(p.name)} (${esc(p.sku)})</option>`).join('');
  const today = todayISO();
  const isEdit = !!tx;
  const t = tx || {};
  const typeLabel = type === 'incoming' ? 'Stock In (Incoming)' : 'Stock Out (Outgoing)';

  const incomingFields = type === 'incoming' ? `
    <div class="form-group"><label>Vendor</label><input id="tx-vendor" value="${esc(t.vendor||t.ref||'')}" placeholder="SAB, Legendary…"></div>
    <div class="form-group"><label>Total Cost ($)</label><input id="tx-cost-total" type="number" min="0" step="0.01" value="${t.cost_total||0}"></div>
    <div class="form-group"><label>Shipping ($)</label><input id="tx-shipping" type="number" min="0" step="0.01" value="${t.shipping||0}"></div>
    <div class="form-group"><label>Cost Each ($)</label><input id="tx-cost-each" type="number" min="0" step="0.01" value="${t.cost_each||0}"></div>` : `
    <div class="form-group"><label>Reference</label><input id="tx-ref" value="${esc(t.ref||t.vendor||'')}" placeholder="C-0001…"></div>`;

  openModal(`<div class="modal">
    <h2>${isEdit ? 'Edit ' : ''}${typeLabel}</h2>
    <div class="form-grid">
      <div class="form-group" style="grid-column:1/-1"><label>Product *</label>
        <select id="tx-product"><option value="">Select product…</option>${opts}</select>
      </div>
      <div class="form-group"><label>Quantity *</label><input id="tx-qty" type="number" min="1" value="${t.qty||1}"></div>
      <div class="form-group"><label>Date</label><input id="tx-date" type="date" value="${t.date||today}"></div>
      ${incomingFields}
      <div class="form-group" style="grid-column:1/-1"><label>Note</label><textarea id="tx-note" rows="2" placeholder="Optional note…">${esc(t.note||'')}</textarea></div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-outline" onclick="closeModal()">Cancel</button>
      <button class="btn ${type==='incoming'?'btn-success':'btn-danger'}" onclick="saveTx('${type}',${txId||'null'})">${isEdit ? 'Update' : 'Confirm'}</button>
    </div>
  </div>`);
}

function saveTx(type, txId=null) {
  const productId = parseInt($('tx-product').value);
  const qty = parseInt($('tx-qty').value);
  if (!productId) { alert('Please select a product.'); return; }
  if (!qty || qty < 1) { alert('Quantity must be at least 1.'); return; }

  const products = DB.products();
  const txs = DB.transactions();

  if (txId) {
    // Edit: reverse old qty effect, apply new
    const old = txs.find(t => t.id === txId);
    if (old) {
      const oldProd = products.find(x => x.id === old.productId);
      if (oldProd) {
        oldProd.qty += old.type === 'incoming' ? -old.qty : old.qty;
      }
    }
  }

  const p = products.find(x => x.id === productId);
  if (!p) return;

  if (type === 'outgoing' && p.qty < qty) {
    if (!confirm(`Only ${p.qty} ${p.unit} in stock. Record outgoing of ${qty} anyway?`)) return;
  }

  p.qty = type === 'incoming' ? p.qty + qty : Math.max(0, p.qty - qty);
  DB.saveProducts(products);

  const record = {
    id: txId || DB.nextId(txs),
    productId, productName: p.name, type, qty,
    date: $('tx-date').value || todayISO(),
    note: $('tx-note').value.trim(),
  };

  if (type === 'incoming') {
    record.vendor = $('tx-vendor').value.trim();
    record.cost_total = parseFloat($('tx-cost-total').value) || 0;
    record.shipping = parseFloat($('tx-shipping').value) || 0;
    record.cost_each = parseFloat($('tx-cost-each').value) || 0;
  } else {
    record.ref = $('tx-ref').value.trim();
  }

  if (txId) {
    txs[txs.findIndex(t => t.id === txId)] = record;
  } else {
    txs.push(record);
  }
  DB.saveTransactions(txs);
  closeModal();
  if (currentView === 'transactions') transactions();
  else if (currentView === 'inventory') inventory();
  else dashboard();
}

// ── Orders ───────────────────────────────────────────────────────────────────
let _ordSort = { col: 'date', dir: -1 };
let _ordTab = 'all', _ordFilter = '';

function ordSortBy(col) {
  if (_ordSort.col === col) _ordSort.dir *= -1;
  else _ordSort = { col, dir: 1 };
  orders(_ordTab, _ordFilter);
}

function orders(tab='all', filter='') {
  _ordTab = tab; _ordFilter = filter;
  let ords = DB.orders();
  if (tab !== 'all') ords = ords.filter(o => tab === 'customer' ? o.type === 'customer' && o.status !== 'archived' : tab === 'supplier' ? o.type === 'supplier' && o.status !== 'archived' : o.status === tab);
  if (tab === 'all') ords = ords.filter(o => o.status !== 'archived');
  if (filter) {
    const q = filter.toLowerCase();
    ords = ords.filter(o => o.ref.toLowerCase().includes(q) || o.party.toLowerCase().includes(q));
  }

  const { col, dir } = _ordSort;
  ords = [...ords].sort((a, b) => {
    let av, bv;
    if (col === 'ref')    { av = a.ref.toLowerCase(); bv = b.ref.toLowerCase(); }
    else if (col === 'type')   { av = a.type; bv = b.type; }
    else if (col === 'party')  { av = a.party.toLowerCase(); bv = b.party.toLowerCase(); }
    else if (col === 'date')   { av = a.date; bv = b.date; }
    else if (col === 'total')  { av = a.items.reduce((s,i) => s + i.qty*i.price, 0); bv = b.items.reduce((s,i) => s + i.qty*i.price, 0); }
    else if (col === 'status') { av = a.status; bv = b.status; }
    else { av = a.date; bv = b.date; }
    return cmp(av, bv, dir);
  });

  const th = (label, c) => sortTh(_ordSort, 'ordSortBy', label, c);

  const rows = ords.map(o => {
    const [label, color] = orderStatusBadge(o.status);
    const total = o.items.reduce((s,i) => s + i.qty * i.price, 0);
    const itemSummary = o.items.slice(0,2).map(i => `${i.qty}× ${esc(i.name)}`).join(', ') + (o.items.length > 2 ? ` +${o.items.length-2} more` : '');
    return `<tr onclick="viewOrder(${o.id})" style="cursor:pointer">
      <td><strong>${esc(o.ref)}</strong></td>
      <td><span class="badge ${o.type==='customer'?'blue':'gray'}">${o.type==='customer'?'Customer':'Supplier'}</span></td>
      <td>${esc(o.party)}</td>
      <td>${fmtDate(o.date)}</td>
      <td class="text-muted" style="font-size:13px">${itemSummary}</td>
      <td>$${fmt(total)}</td>
      <td onclick="event.stopPropagation()">
        <select class="status-select" onchange="quickStatusChange(${o.id},this.value)">
          ${['pending','confirmed','shipped','delivered','cancelled','archived'].map(s=>`<option value="${s}" ${o.status===s?'selected':''}>${s.charAt(0).toUpperCase()+s.slice(1)}</option>`).join('')}
        </select>
      </td>
      <td>
        <div style="display:flex;gap:6px" onclick="event.stopPropagation()">
          <button class="btn btn-outline btn-sm" onclick="editOrder(${o.id})">✏️</button>
          <button class="btn btn-outline btn-sm" style="color:var(--danger)" onclick="deleteOrder(${o.id})">🗑</button>
        </div>
      </td>
    </tr>`;
  }).join('') || `<tr><td colspan="8"><div class="empty"><div class="icon">🛒</div><p>No orders found</p></div></td></tr>`;

  setContent(`
    <div class="tabs">
      <div class="tab ${tab==='all'?'active':''}" onclick="orders('all')">All Orders</div>
      <div class="tab ${tab==='customer'?'active':''}" onclick="orders('customer')">Customer</div>
      <div class="tab ${tab==='supplier'?'active':''}" onclick="orders('supplier')">Supplier</div>
      <div class="tab ${tab==='pending'?'active':''}" onclick="orders('pending')">Pending</div>
      <div class="tab ${tab==='archived'?'active':''}" onclick="orders('archived')">Archived</div>
    </div>
    <div class="toolbar">
      <div class="search"><input type="text" placeholder="Search by reference or party…" value="${esc(filter)}" oninput="orders('${tab}',this.value)"></div>
      <button class="btn btn-outline" onclick="exportOrdersCSV()">⬇ Export CSV</button>
      <button class="btn btn-primary" onclick="orderForm(null)">+ New Order</button>
    </div>
    <div class="card">
      <div class="table-wrap"><table>
        <thead><tr>${th('Reference','ref')}${th('Type','type')}${th('Party','party')}${th('Date','date')}<th>Items</th>${th('Total','total')}${th('Status','status')}<th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>
  `);
}

function viewOrder(id) {
  const o = DB.orders().find(x => x.id === id);
  if (!o) return;
  const [label, color] = orderStatusBadge(o.status);
  const total = o.items.reduce((s,i) => s + i.qty * i.price, 0);
  const itemRows = o.items.map(i => `<tr>
    <td>${esc(i.name)}</td>
    <td class="text-muted">${esc(i.sku)}</td>
    <td>${i.qty}</td>
    <td>$${fmt(i.price)}</td>
    <td>$${fmt(i.qty * i.price)}</td>
  </tr>`).join('');
  openModal(`<div class="modal" style="max-width:600px">
    <h2>${esc(o.ref)}</h2>
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:18px">
      <span class="badge ${o.type==='customer'?'blue':'gray'}">${o.type==='customer'?'Customer Order':'Supplier Order'}</span>
      <span class="badge ${color}">${label}</span>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:18px">
      <div><div class="text-muted" style="margin-bottom:3px">Party</div><strong>${esc(o.party)}</strong></div>
      <div><div class="text-muted" style="margin-bottom:3px">Date</div><strong>${fmtDate(o.date)}</strong></div>
      ${o.notes ? `<div style="grid-column:1/-1"><div class="text-muted" style="margin-bottom:3px">Notes</div><span>${esc(o.notes)}</span></div>` : ''}
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th>Item</th><th>SKU</th><th>Qty</th><th>Unit Price</th><th>Subtotal</th></tr></thead>
      <tbody>${itemRows}</tbody>
      <tfoot><tr><td colspan="4" style="text-align:right;font-weight:600">Total</td><td><strong>$${fmt(total)}</strong></td></tr></tfoot>
    </table></div>
    <div class="modal-footer">
      <button class="btn btn-outline" onclick="closeModal()">Close</button>
      <button class="btn btn-primary" onclick="closeModal();editOrder(${id})">Edit Order</button>
    </div>
  </div>`);
}

function editOrder(id) { orderForm(id); }

function orderForm(id) {
  const ords = DB.orders();
  const o = id ? ords.find(x => x.id === id) : null;
  if (o?._store) { alert('Storefront orders can only be changed by updating their status in the Orders list.'); return; }
  const today = todayISO();
  const products = DB.products();
  const productOpts = products.map(p => `<option value="${esc(p.sku)}" data-name="${esc(p.name)}" data-price="${p.price}">${esc(p.name)} (${esc(p.sku)})</option>`).join('');

  const items = o ? o.items : [{ name:'', sku:'', qty:1, price:0 }];
  function itemRow(item, i) {
    return `<tr id="item-row-${i}">
      <td><select onchange="fillItem(this,${i})" class="item-sku-${i}" style="width:100%;min-width:140px">
        <option value="">Select…</option>${productOpts.replace(`value="${esc(item.sku)}"`, `value="${esc(item.sku)}" selected`)}
        <option value="__custom__" ${!products.find(p=>p.sku===item.sku)&&item.sku?'selected':''}>Custom…</option>
      </select></td>
      <td><input id="item-name-${i}" value="${esc(item.name)}" placeholder="Item name" style="min-width:120px"></td>
      <td><input id="item-qty-${i}" type="number" min="1" value="${item.qty}" style="width:70px"></td>
      <td><input id="item-price-${i}" type="number" min="0" step="0.01" value="${fmt(item.price)}" style="width:90px"></td>
      <td><button class="btn btn-outline btn-sm" style="color:var(--danger)" onclick="removeItemRow(${i})">✕</button></td>
    </tr>`;
  }

  openModal(`<div class="modal" style="max-width:640px">
    <h2>${o ? 'Edit Order' : 'New Order'}</h2>
    <div class="form-grid" style="margin-bottom:16px">
      <div class="form-group"><label>Type</label>
        <select id="o-type" onchange="${o ? '' : 'autoFillOrderRef()'}">
          <option value="customer" ${o?.type==='customer'?'selected':''}>Customer Order</option>
          <option value="supplier" ${o?.type==='supplier'?'selected':''}>Supplier Order</option>
        </select>
      </div>
      <div class="form-group"><label>Party *</label><input id="o-party" value="${esc(o?.party||'')}" placeholder="Customer / Supplier name"></div>
      <div class="form-group"><label>Reference *</label><input id="o-ref" value="${esc(o?.ref||'')}" placeholder="Auto-filled"></div>
      <div class="form-group"><label>Date</label><input id="o-date" type="date" value="${o?.date||today}"></div>
      <div class="form-group"><label>Status</label>
        <select id="o-status">
          ${['pending','confirmed','shipped','delivered','cancelled'].map(s=>`<option value="${s}" ${o?.status===s?'selected':''}>${s.charAt(0).toUpperCase()+s.slice(1)}</option>`).join('')}
        </select>
      </div>
      <div class="form-group"><label>Notes</label><input id="o-notes" value="${esc(o?.notes||'')}" placeholder="Optional"></div>
    </div>
    <div style="margin-bottom:10px;font-weight:600;font-size:14px">Order Items</div>
    <div class="table-wrap"><table id="items-table">
      <thead><tr><th>Product</th><th>Name</th><th>Qty</th><th>Unit Price</th><th></th></tr></thead>
      <tbody id="items-body">${items.map((it,i)=>itemRow(it,i)).join('')}</tbody>
    </table></div>
    <button class="btn btn-outline btn-sm mt-16" onclick="addItemRow()">+ Add Item</button>
    <div class="modal-footer">
      <button class="btn btn-outline" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" onclick="saveOrder(${id||'null'})">Save Order</button>
    </div>
  </div>`);
  window._itemCount = items.length;
  if (!id) setTimeout(autoFillOrderRef, 0);
}

// Next free order reference for a prefix ('C' = customer, 'S' = supplier), e.g. C-0021.
function nextOrderRef(prefix) {
  const re = new RegExp(`^${prefix}-(\\d+)$`);
  const nums = DB.orders()
    .map(o => { const m = o.ref?.match(re); return m ? parseInt(m[1]) : 0; })
    .filter(n => n > 0);
  return `${prefix}-${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(4,'0')}`;
}

function autoFillOrderRef() {
  const type = $('o-type')?.value;
  if (!type) return;
  const ref = $('o-ref');
  if (ref) ref.value = nextOrderRef(type === 'customer' ? 'C' : 'S');
}

function fillItem(sel, i) {
  const opt = sel.options[sel.selectedIndex];
  if (sel.value === '__custom__') {
    $(`item-name-${i}`).value = '';
    $(`item-price-${i}`).value = '0';
    return;
  }
  if (opt.dataset.name) {
    $(`item-name-${i}`).value = opt.dataset.name;
    $(`item-price-${i}`).value = opt.dataset.price || '0';
  }
}

function addItemRow() {
  const i = window._itemCount++;
  const products = DB.products();
  const productOpts = products.map(p => `<option value="${esc(p.sku)}" data-name="${esc(p.name)}" data-price="${p.price}">${esc(p.name)} (${esc(p.sku)})</option>`).join('');
  const row = document.createElement('tr');
  row.id = `item-row-${i}`;
  row.innerHTML = `
    <td><select onchange="fillItem(this,${i})" style="width:100%;min-width:140px">
      <option value="">Select…</option>${productOpts}
      <option value="__custom__">Custom…</option>
    </select></td>
    <td><input id="item-name-${i}" placeholder="Item name" style="min-width:120px"></td>
    <td><input id="item-qty-${i}" type="number" min="1" value="1" style="width:70px"></td>
    <td><input id="item-price-${i}" type="number" min="0" step="0.01" value="0" style="width:90px"></td>
    <td><button class="btn btn-outline btn-sm" style="color:var(--danger)" onclick="removeItemRow(${i})">✕</button></td>`;
  $('items-body').appendChild(row);
}

function removeItemRow(i) {
  const row = $(`item-row-${i}`);
  if (row) row.remove();
}

function saveOrder(id) {
  const ref = $('o-ref').value.trim();
  const party = $('o-party').value.trim();
  if (!ref || !party) { alert('Reference and party are required.'); return; }

  const items = [];
  $('items-body').querySelectorAll('tr').forEach(row => {
    const ri = row.id.replace('item-row-','');
    const name = $(`item-name-${ri}`)?.value.trim();
    const skuSel = row.querySelector('select');
    const sku = skuSel?.value === '__custom__' ? '' : skuSel?.value || '';
    const qty = parseInt($(`item-qty-${ri}`)?.value) || 1;
    const price = parseFloat($(`item-price-${ri}`)?.value) || 0;
    if (name) items.push({ name, sku, qty, price });
  });
  if (!items.length) { alert('Add at least one item.'); return; }

  const ords = DB.orders();
  const o = {
    id: id || DB.nextId(ords),
    ref, party,
    type: $('o-type').value,
    date: $('o-date').value,
    status: $('o-status').value,
    notes: $('o-notes').value.trim(),
    items,
  };
  const prev = id ? ords.find(x => x.id === id) : null;
  const prevStatus = prev?.status;
  const newStatus = o.status;

  if (id) { ords[ords.findIndex(x => x.id === id)] = o; }
  else { ords.push(o); }
  DB.saveOrders(ords);

  // Adjust stock if the status crossed the shipped/delivered boundary
  const products = DB.products();
  if (applyOrderStock(o, prevStatus, newStatus, products)) DB.saveProducts(products);

  closeModal();
  orders();
}

function deleteOrder(id) {
  const o = DB.orders().find(x => x.id === id);
  if (o?._store) { alert('Storefront orders cannot be deleted here. Set the status to archived instead.'); return; }
  if (!confirm('Delete this order?')) return;
  // Undo the order's stock effect first (e.g. a shipped customer order returns its items to stock)
  const products = DB.products();
  if (o && applyOrderStock(o, o.status, 'deleted', products)) DB.saveProducts(products);
  DB.saveOrders(DB.orders().filter(x => x.id !== id));
  orders();
}

// ── Auth ──────────────────────────────────────────────────────────────────────
function showLoginModal() {
  $('app').style.display = 'none';
  document.body.insertAdjacentHTML('beforeend', `
    <div id="login-screen">
      <div class="login-box">
        <div class="login-logo">
          ${logoHTML(LOGIN_LOGO)}
          <div style="text-align:left">
            <div style="font-size:15px;font-weight:800;letter-spacing:1.5px">LOYAL</div>
            <div style="font-size:10px;font-weight:500;letter-spacing:2.5px;color:var(--text-muted)">COMPOUNDS</div>
          </div>
        </div>
        <h2>Admin Login</h2>
        <p class="login-sub">Sign in to manage inventory.</p>
        <div class="form-group" style="text-align:left;margin-bottom:12px">
          <label>Email</label>
          <input type="email" id="login-email" placeholder="you@loyalpeptides.com" onkeydown="if(event.key==='Enter')$('login-pass').focus()">
        </div>
        <div class="form-group" style="text-align:left">
          <label>Password</label>
          <input type="password" id="login-pass" placeholder="Password" onkeydown="if(event.key==='Enter')submitLogin()">
        </div>
        <div class="login-error" id="login-error"></div>
        <button class="btn btn-primary" style="width:100%;margin-top:16px" id="login-btn" onclick="submitLogin()">Sign In</button>
        <a href="./" class="login-back">← Back to inventory</a>
      </div>
    </div>`);
  setTimeout(() => $('login-email')?.focus(), 50);
}

async function submitLogin() {
  const email = $('login-email').value.trim();
  const pass  = $('login-pass').value;
  $('login-btn').textContent = 'Signing in…';
  $('login-btn').disabled = true;
  const { error } = await _sb.auth.signInWithPassword({ email, password: pass });
  if (error) {
    $('login-error').textContent = 'Invalid email or password.';
    $('login-btn').textContent = 'Sign In';
    $('login-btn').disabled = false;
    $('login-pass').value = '';
    $('login-pass').focus();
  } else {
    // Data was loaded before sign-in (as a customer), so reload to get admin-level rows
    try {
      await DB.load();
    } catch(e) {
      alert('Signed in, but could not load data: ' + (e.message || e));
    }
    document.getElementById('login-screen').remove();
    $('app').style.display = '';
    navigate('dashboard');
  }
}

// ── Settings ──────────────────────────────────────────────────────────────────
function settings() {
  setContent(`
    <div style="max-width:480px;display:flex;flex-direction:column;gap:20px">
      <div class="card">
        <div class="section-hdr"><h2>Change Password</h2></div>
        <div class="form-grid">
          <div class="form-group"><label>New Password</label><input type="password" id="s-new" placeholder="New password"></div>
          <div class="form-group"><label>Confirm Password</label><input type="password" id="s-confirm" placeholder="Confirm password"></div>
        </div>
        <div class="modal-footer"><button class="btn btn-primary" onclick="changePassword()">Update Password</button></div>
      </div>
    </div>`);
}

async function changePassword() {
  const newVal = $('s-new').value.trim();
  const confirm = $('s-confirm').value.trim();
  if (!newVal) { alert('Enter a new password.'); return; }
  if (newVal !== confirm) { alert('Passwords do not match.'); return; }
  const { error } = await _sb.auth.updateUser({ password: newVal });
  if (error) alert('Error: ' + error.message);
  else { $('s-new').value = ''; $('s-confirm').value = ''; alert('Password updated.'); }
}

async function syncData() {
  const btn = document.getElementById('sync-btn');
  if (btn) { btn.disabled = true; btn.textContent = '⟳ Syncing…'; }
  try {
    await DB._writes;
    if (DB._failed.size && !confirm(`Unsaved changes to ${[...DB._failed].join(', ')} failed to reach the database and will be lost if you sync. Sync anyway?`)) return;
    await DB.load();
    DB._failed.clear();
    if (views[currentView]) views[currentView]();
  } catch(e) {
    alert('Sync failed: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '⟳ Sync'; }
  }
}

async function logout() {
  await _sb.auth.signOut();
  window.location.href = './';
}

// Moves stock when an order's status crosses the boundary where it counts: customer orders leave stock
// when shipped, supplier orders add stock when delivered. Returns true if any product changed.
function applyOrderStock(o, prevStatus, newStatus, products) {
  let changed = false;
  const apply = (fn, skipBlankSku) => o.items.forEach(item => {
    if (skipBlankSku && !item.sku) return;
    const p = products.find(x => x.sku === item.sku);
    if (p) { fn(p, item.qty); changed = true; }
  });
  const take = (p, n) => { p.qty = Math.max(0, p.qty - n); };
  const give = (p, n) => { p.qty += n; };

  if (o.type === 'customer') {
    const wasShipped = prevStatus === 'shipped' || prevStatus === 'delivered';
    const isShipped  = newStatus  === 'shipped' || newStatus  === 'delivered';
    if (!wasShipped && isShipped) apply(take, false);
    else if (wasShipped && !isShipped) apply(give, false);
  } else if (o.type === 'supplier') {
    const wasDelivered = prevStatus === 'delivered';
    const isDelivered  = newStatus  === 'delivered';
    if (!wasDelivered && isDelivered) apply(give, true);
    else if (wasDelivered && !isDelivered) apply(take, true);
  }
  return changed;
}

function quickStatusChange(id, newStatus) {
  const ords = DB.orders();
  const o = ords.find(x => x.id === id);
  if (!o) return;
  const prevStatus = o.status;
  o.status = newStatus;
  DB.saveOrders(ords);

  const products = DB.products();
  if (applyOrderStock(o, prevStatus, newStatus, products)) DB.saveProducts(products);
}

function exportInventoryCSV() {
  const headers = ['Name','SKU','Category','Qty','Reorder','Avg Cost','Price','F&F Price','Singles US','Kit Price','Status'];
  const rows = DB.products().map(p => {
    const [label] = stockStatus(p.qty, p.reorder);
    return [p.name, p.sku, p.category, p.qty, p.reorder, p.cost, p.price, p.fff_price, p.singles_price_us, p.kit_price, label];
  });
  exportCSV(headers, rows, `inventory-${todayISO()}.csv`);
}

function exportOrdersCSV() {
  const headers = ['Reference','Type','Party','Date','Status','Items','Total'];
  const rows = DB.orders().map(o => {
    const total = o.items.reduce((s,i) => s + i.qty * i.price, 0);
    const itemSummary = o.items.map(i => `${i.qty}x ${i.name}`).join('; ');
    return [o.ref, o.type, o.party, o.date, o.status, itemSummary, total.toFixed(2)];
  });
  exportCSV(headers, rows, `orders-${todayISO()}.csv`);
}

// ── Customer view ─────────────────────────────────────────────────────────────
const SHIPPING_FEE = 10;           // flat customer shipping, in dollars
const SUPPORT_PHONE = '13143233579'; // WhatsApp/SMS number that receives customer orders
let _cvSort = { col: 'name', dir: 1 };
let _cvFilter = '';
let _cvCart = [];

// Categories the customer screen shows. ?category=oils,orals (comma-separated, case-insensitive)
// overrides everything. Otherwise the page's window.CUSTOMER_CATEGORIES applies (set by
// oils-orals.html), and failing that, Peptides (index.html).
function cvCategoriesFromURL() {
  const raw = new URLSearchParams(window.location.search).get('category') || '';
  const list = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (list.length) return list;
  const pageDefault = (window.CUSTOMER_CATEGORIES || ['Peptides']).map(s => String(s).trim().toLowerCase());
  return pageDefault;
}

// Products whose category matches the URL's categories (case- and whitespace-insensitive)
function cvProductsInView() {
  const cats = cvCategoriesFromURL();
  return DB.products().filter(p => cats.includes((p.category || '').trim().toLowerCase()));
}

function cvShowOrder() {
  const existing = document.getElementById('cv-order-modal');
  if (existing) { existing.remove(); return; }
  _cvCart = [];
  const peptides = cvProductsInView().filter(p => p.qty > 0);
  document.body.insertAdjacentHTML('beforeend', `
    <div id="cv-order-modal" style="position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:1000;display:flex;align-items:flex-start;justify-content:center;padding:24px;overflow-y:auto">
      <div style="background:var(--bg);border-radius:12px;width:100%;max-width:560px;padding:24px;margin:auto">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px">
          <h2 style="font-size:18px;font-weight:700">Place an Order</h2>
          <button onclick="document.getElementById('cv-order-modal').remove()" style="background:none;border:none;font-size:20px;cursor:pointer;color:var(--text-muted);line-height:1">✕</button>
        </div>
        <div style="margin-bottom:16px">
          <label style="font-weight:600;font-size:14px;display:block;margin-bottom:8px">Add Products</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <select id="cv-ord-sku" style="flex:1;min-width:200px">
              <option value="">Select a product…</option>
              ${peptides.map(p => `<option value="${esc(p.sku)}" data-name="${esc(p.name)}" data-price="${p.price}" data-max="${p.qty}">${esc(p.name)}${p.price > 0 ? ' — $'+fmt(p.price) : ''}</option>`).join('')}
            </select>
            <input id="cv-ord-qty" type="number" min="1" value="1" style="width:64px">
            <button class="btn btn-primary" onclick="cvAddCartItem()">Add</button>
          </div>
        </div>
        <div id="cv-cart-section"></div>
        <div style="margin-top:20px">
          <label style="font-weight:600;font-size:14px;display:block;margin-bottom:8px">Shipping Information</label>
          <div style="display:flex;flex-direction:column;gap:8px">
            <input id="cv-ship-name" type="text" placeholder="Full name" style="width:100%;box-sizing:border-box">
            <input id="cv-ship-addr" type="text" placeholder="Street address" style="width:100%;box-sizing:border-box">
            <div style="display:flex;gap:8px">
              <input id="cv-ship-city" type="text" placeholder="City" style="flex:1;min-width:0">
              <input id="cv-ship-state" type="text" placeholder="State" style="width:72px">
              <input id="cv-ship-zip" type="text" placeholder="ZIP" style="width:88px">
            </div>
            <select id="cv-pay" style="width:100%;box-sizing:border-box">
              <option value="">Choose a payment method…</option>
              <option value="venmo">Venmo</option>
              <option value="paypal">PayPal</option>
              <option value="zelle">Zelle</option>
              <option value="crypto">Crypto</option>
            </select>
          </div>
        </div>
        <div style="margin-top:16px;background:var(--bg-alt,#f8fafc);border:1px solid var(--border,#e2e8f0);border-radius:8px;padding:14px">
          <div style="font-size:12px;color:var(--text-muted);margin-bottom:10px;font-weight:600;text-transform:uppercase;letter-spacing:.5px">Payment Methods Accepted</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <span style="background:#008CFF;color:#fff;border-radius:6px;padding:6px 12px;font-size:13px;font-weight:600">Venmo</span>
            <span style="background:#003087;color:#fff;border-radius:6px;padding:6px 12px;font-size:13px;font-weight:600">PayPal</span>
            <span style="background:#6B21A8;color:#fff;border-radius:6px;padding:6px 12px;font-size:13px;font-weight:600">Zelle</span>
            <span style="background:#F7931A;color:#fff;border-radius:6px;padding:6px 12px;font-size:13px;font-weight:600">Crypto</span>
          </div>
        </div>
        <div id="cv-disclaimers" style="margin-top:16px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:14px;font-size:13px;line-height:1.5;color:#78350f">
          <div style="font-weight:700;font-size:14px;margin-bottom:10px">Order Policies &amp; Disclaimers</div>
          <p style="margin-bottom:8px"><strong>🚫 NO REFUNDS OR CANCELLATIONS:</strong> Once your order has been placed and payment has been submitted, all sales are FINAL. No refunds, cancellations, or removal of items will be permitted.</p>
          <p style="margin-bottom:8px"><strong>📦 SHIPPING &amp; LIABILITY:</strong> We are not responsible for damaged, lost, stolen, or delayed packages once they have been handed over to the shipping carrier. Once your package leaves our possession, responsibility for shipping-related issues transfers to the carrier.</p>
          <p style="margin-bottom:8px"><strong>🛡️ ADDITIONAL INSURANCE:</strong> Additional shipping insurance is available for purchase and is highly recommended to help protect your order against loss, theft, or damage during transit.</p>
          <p style="margin-bottom:8px"><strong>📝 ORDER FORM EDITS:</strong> You may edit your order form to ADD additional items, but you CANNOT remove items once your order has been submitted.</p>
          <p style="margin-bottom:8px"><strong>❤️ PLEASE ORDER RESPONSIBLY!</strong></p>
          <p style="margin-bottom:8px">Make sure you review your entire order, understand the shipping risks, and agree to these terms before submitting payment.</p>
          <p style="margin-bottom:10px">By placing your order, you acknowledge and accept these policies.</p>
          <label style="display:flex;align-items:flex-start;gap:8px;font-weight:600;cursor:pointer">
            <input type="checkbox" id="cv-agree" style="width:auto;margin:3px 0 0">
            <span>I have read and agree to these order policies.</span>
          </label>
        </div>
        <div style="margin-top:20px;display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn btn-primary" style="flex:1;min-width:160px" onclick="cvSendOrder('whatsapp')">📲 Send via WhatsApp</button>
          <button class="btn btn-outline" style="flex:1;min-width:160px" onclick="cvSendOrder('sms')">💬 Send via Messages</button>
        </div>
      </div>
    </div>
  `);
  cvRenderCart();
}

function cvAddCartItem() {
  const sel = document.getElementById('cv-ord-sku');
  const qtyEl = document.getElementById('cv-ord-qty');
  if (!sel || !sel.value) return;
  const opt = sel.options[sel.selectedIndex];
  const sku = sel.value;
  const name = opt.dataset.name;
  const price = parseFloat(opt.dataset.price) || 0;
  const max = parseInt(opt.dataset.max) || 999;
  let qty = parseInt(qtyEl.value) || 1;
  if (qty < 1) qty = 1;
  if (qty > max) qty = max;
  const existing = _cvCart.find(i => i.sku === sku);
  if (existing) {
    existing.qty = Math.min(existing.qty + qty, max);
  } else {
    _cvCart.push({ sku, name, qty, price });
  }
  qtyEl.value = 1;
  cvRenderCart();
}

function cvRemoveCartItem(sku) {
  _cvCart = _cvCart.filter(i => i.sku !== sku);
  cvRenderCart();
}

function cvRenderCart() {
  const el = document.getElementById('cv-cart-section');
  if (!el) return;
  if (!_cvCart.length) {
    el.innerHTML = `<div style="color:var(--text-muted);font-size:14px;padding:4px 0 8px">No items added yet.</div>`;
    return;
  }
  const total = _cvCart.reduce((s, i) => s + i.qty * i.price, 0);
  el.innerHTML = `
    <div style="border:1px solid var(--border,#e2e8f0);border-radius:8px;overflow:hidden;margin-bottom:4px">
      ${_cvCart.map(i => `
        <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid var(--border,#e2e8f0)">
          <div>
            <div style="font-weight:600;font-size:14px">${esc(i.name)}</div>
            <div style="font-size:12px;color:var(--text-muted)">Qty: ${i.qty}${i.price > 0 ? ' &middot; $'+fmt(i.price)+' each' : ''}</div>
          </div>
          <div style="display:flex;align-items:center;gap:14px">
            ${i.price > 0 ? `<strong>$${fmt(i.qty * i.price)}</strong>` : ''}
            <button onclick="cvRemoveCartItem('${esc(i.sku)}')" style="background:none;border:none;color:var(--text-muted);cursor:pointer;font-size:18px;line-height:1;padding:0">✕</button>
          </div>
        </div>
      `).join('')}
      ${total > 0 ? `
        <div style="padding:8px 14px;display:flex;justify-content:space-between;font-size:13px;color:var(--text-muted)"><span>Subtotal</span><span>$${fmt(total)}</span></div>
        <div style="padding:8px 14px;display:flex;justify-content:space-between;font-size:13px;color:var(--text-muted)"><span>Shipping</span><span>$${fmt(SHIPPING_FEE)}</span></div>
        <div style="padding:10px 14px;display:flex;justify-content:space-between;font-weight:700;font-size:15px;border-top:1px solid var(--border,#e2e8f0)"><span>Total</span><span>$${fmt(total + SHIPPING_FEE)}</span></div>
      ` : ''}
    </div>
  `;
}

async function cvSendOrder(channel) {
  if (!_cvCart.length) { alert('Please add at least one item to your order.'); return; }
  if (!document.getElementById('cv-agree')?.checked) { alert('Please read and agree to the order policies before sending.'); return; }
  const name  =document.getElementById('cv-ship-name')?.value.trim() || '';
  const addr  = document.getElementById('cv-ship-addr')?.value.trim() || '';
  const city  = document.getElementById('cv-ship-city')?.value.trim() || '';
  const state = document.getElementById('cv-ship-state')?.value.trim() || '';
  const zip   = document.getElementById('cv-ship-zip')?.value.trim() || '';
  if (!name || !addr || !city || !state || !zip) {
    alert('Please fill in all shipping information before sending.');
    return;
  }
  const payment = document.getElementById('cv-pay')?.value || '';
  if (!payment) { alert('Please choose a payment method before sending.'); return; }
  const subtotal = _cvCart.reduce((s, i) => s + i.qty * i.price, 0);
  const shipping = SHIPPING_FEE;
  const total = subtotal + shipping;

  // Save the order before opening the message, so the admin sees it and the customer gets a reference
  const ref = 'W-' + Date.now().toString(36).toUpperCase();
  const { error } = await _sb.from('store_orders').insert({
    order_number: ref,
    email: '',                       // not collected on this form; contact happens by text/WhatsApp
    ship_name: name,
    address1: addr,
    city, state, zip,
    payment_method: payment,
    items: _cvCart.map(i => ({ name: i.name, sku: i.sku, qty: i.qty, price: i.price })),
    subtotal, shipping, discount: 0, total,
  });
  if (error) {
    console.error('store_orders insert error:', error);
    alert('Sorry, we could not save your order. Please try again.\n\n' + (error.message || error));
    return;
  }

  const lines = _cvCart.map(i => `• ${i.name} x${i.qty}${i.price > 0 ? ' — $'+fmt(i.qty*i.price) : ''}`).join('\n');
  const msg = [
    "Hi! I'd like to place an order with Loyal Compounds.",
    '',
    `Order #: ${ref}`,
    `Payment: ${payment}`,
    '',
    'ORDER:',
    lines,
    ...(subtotal > 0 ? ['', `Subtotal: $${fmt(subtotal)}`, `Shipping: $${fmt(shipping)}`, `Total: $${fmt(total)}`] : []),
    '',
    'SHIP TO:',
    name,
    addr,
    `${city}, ${state} ${zip}`,
    '',
    'Payment methods: Venmo, PayPal, Zelle, Crypto',
  ].join('\n');
  const encoded = encodeURIComponent(msg);
  if (channel === 'whatsapp') {
    window.open(`https://wa.me/${SUPPORT_PHONE}?text=${encoded}`, '_blank');
  } else {
    window.location.href = `sms:+${SUPPORT_PHONE}?body=${encoded}`;
  }
}

function cvSortBy(col) {
  if (_cvSort.col === col) _cvSort.dir *= -1;
  else _cvSort = { col, dir: 1 };
  renderCustomerTable();
}

function renderCustomerTable() {
  let products = cvProductsInView();
  if (_cvFilter) {
    const q = _cvFilter.toLowerCase();
    products = products.filter(p => p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q));
  }
  const onOrderBySku = getOnOrderBySku();

  const { col, dir } = _cvSort;
  const sorted = [...products].sort((a, b) => {
    let av, bv;
    if (col === 'name') { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
    else if (col === 'sku') { av = a.sku.toLowerCase(); bv = b.sku.toLowerCase(); }
    else if (col === 'qty') { av = a.qty; bv = b.qty; }
    else if (col === 'status') { av = stockStatus(a.qty, a.reorder)[0]; bv = stockStatus(b.qty, b.reorder)[0]; }
    else if (col === 'price') { av = a.price || 0; bv = b.price || 0; }
    else { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
    return cmp(av, bv, dir);
  });

  const th = (label, c) => sortTh(_cvSort, 'cvSortBy', label, c);

  const rows = sorted.map(p => {
    const onOrder = onOrderBySku[p.sku] || 0;
    const [label, color] = stockStatus(p.qty, p.reorder);
    return `<tr>
      <td><strong>${esc(p.name)}</strong></td>
      <td class="text-muted">${esc(p.sku)}</td>
      <td>
        <div style="display:flex;align-items:center;gap:8px">
          <strong>${p.qty}</strong>
          ${onOrder > 0 ? `<span class="badge blue" style="font-size:11px">${onOrder} on order</span>` : ''}
        </div>
      </td>
      <td><span class="badge ${color}">${label}</span></td>
      <td>${p.price > 0 ? '<strong>$'+fmt(p.price)+'</strong>' : '<span class="text-muted">—</span>'}</td>
    </tr>`;
  }).join('');

  const tbody = document.getElementById('cv-tbody');
  const thead = document.getElementById('cv-thead');
  if (tbody) tbody.innerHTML = rows;
  if (thead) thead.innerHTML = `<tr>${th('Name','name')}${th('SKU','sku')}${th('Qty / On Order','qty')}${th('Status','status')}${th('Price','price')}</tr>`;
}

function customerView() {
  document.getElementById('app').style.display = 'none';
  document.body.insertAdjacentHTML('beforeend', `
    <div style="min-height:100vh;background:var(--bg);display:flex;flex-direction:column">
      <header style="background:var(--text);padding:16px 24px;display:flex;align-items:center;gap:14px">
        ${logoHTML(CUSTOMER_LOGO)}
        <div>
          <div style="font-size:16px;font-weight:800;letter-spacing:1.5px;color:#fff">LOYAL</div>
          <div style="font-size:10px;font-weight:500;letter-spacing:2.5px;color:#94a3b8">COMPOUNDS</div>
        </div>

      </header>
      <div style="padding:24px;max-width:900px;margin:0 auto;width:100%">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:20px">
          <div>
            <h2 style="font-size:20px;font-weight:700">Available Inventory</h2>
            <p style="color:var(--text-muted);font-size:14px;margin-top:4px">Current stock levels and pricing.</p>
          </div>
          <div style="display:flex;gap:10px;align-items:center">
            <input type="text" placeholder="Search products…" style="width:220px;margin:0" oninput="_cvFilter=this.value;renderCustomerTable()">
            <button class="btn btn-primary" onclick="cvShowOrder()">Place an Order</button>
          </div>
        </div>
        <div class="card">
          <div class="table-wrap"><table>
            <thead id="cv-thead"></thead>
            <tbody id="cv-tbody"></tbody>
          </table></div>
        </div>
      </div>
    </div>
  `);
  renderCustomerTable();
}

// ── Init ─────────────────────────────────────────────────────────────────────
(async () => {
  const loading = document.createElement('div');
  loading.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:var(--bg);z-index:9999;font-size:15px;color:var(--text-muted)';
  loading.textContent = 'Loading…';
  document.body.appendChild(loading);

  try {
    await DB.load();
  } catch(e) {
    loading.textContent = 'Failed to connect to database. Check your connection and reload.';
    console.error(e);
    return;
  }

  loading.remove();

  const _params = new URLSearchParams(window.location.search);
  if (_params.has('admin')) {
    const { data: { session } } = await _sb.auth.getSession();
    if (session) {
      const email = session.user.email;
      const name = email.split('@')[0];
      const el = document.getElementById('topbar-user');
      if (el) el.textContent = name.charAt(0).toUpperCase() + name.slice(1);
      navigate('dashboard');
    } else {
      showLoginModal();
    }
  } else {
    customerView();
  }
})();
