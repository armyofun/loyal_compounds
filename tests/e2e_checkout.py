"""
End-to-end checks for the storefront -> store_orders -> admin flow in app.js.
Supabase is replaced by an in-memory stub injected via route interception, so
no real database rows are written.
"""
import json, sys, pathlib, urllib.parse
from playwright.sync_api import sync_playwright

APP = pathlib.Path("/home/droid/projects/loyal_compounds/index.html").as_uri()

STUB = r"""
(() => {
  const state = {
    tables: {
      products: [{ id: 1, name: 'BPC-157 10mg', sku: 'BPC10', category: 'Peptides', qty: 20, reorder: 5,
                   cost: 10, price: 40, fff_price: 35, singles_price_us: 40, kit_price: 0, status: 'active' }],
      transactions: [],
      orders: [],
      store_orders: JSON.parse(JSON.stringify(window.__seed || [])),
    },
    calls: [],           // every write the app attempts: {op, table, payload|patch, filters}
    failInsert: false,
    session: null,
  };
  window.__stub = state;

  function rowsOf(t, filters) {
    return state.tables[t].filter(r => filters.every(([c, v]) => r[c] === v));
  }

  class Q {
    constructor(t) { this.t = t; this.op = 'select'; this.filters = []; this.payload = null; }
    select() { return this; }
    order() { return this; }
    eq(c, v) { this.filters.push([c, v]); return this; }
    in(c, vs) { this.filters.push([c, null, vs]); return this; }
    insert(rows) { this.op = 'insert'; this.payload = rows; return this; }
    upsert(rows) { this.op = 'upsert'; this.payload = rows; return this; }
    update(patch) { this.op = 'update'; this.payload = patch; return this; }
    delete() { this.op = 'delete'; return this; }
    then(res, rej) { return Promise.resolve(this.run()).then(res, rej); }
    run() {
      const t = this.t, rows = state.tables[t];
      if (this.op === 'select') return { data: JSON.parse(JSON.stringify(rows)), error: null };
      state.calls.push({ op: this.op, table: t, payload: this.payload, filters: this.filters });
      if (this.op === 'insert' && t === 'store_orders' && state.failInsert)
        return { data: null, error: { message: 'stub: insert rejected by RLS' } };
      if (this.op === 'insert' || this.op === 'upsert') {
        const list = Array.isArray(this.payload) ? this.payload : [this.payload];
        for (const r of list) {
          const i = rows.findIndex(x => x.id === r.id);
          if (i >= 0) rows[i] = { ...rows[i], ...r };
          else rows.push({ id: rows.length ? Math.max(...rows.map(x => x.id)) + 1 : 1,
                           created_at: new Date().toISOString(), status: 'awaiting_payment', ...r });
        }
        return { data: null, error: null };
      }
      if (this.op === 'update') {
        rowsOf(t, this.filters).forEach(r => Object.assign(r, this.payload));
        return { data: null, error: null };
      }
      if (this.op === 'delete') {
        state.tables[t] = rows.filter(r => !rowsOf(t, this.filters).includes(r));
        return { data: null, error: null };
      }
    }
  }

  // Stand-in for the create-order edge function: prices come from the products table, shipping is flat $10.
  let seq = 1000;
  const functions = {
    invoke: async (name, { body }) => {
      state.calls.push({ op: 'invoke', table: 'fn:' + name, payload: body });
      if (state.failInsert) {
        const resp = new Response(JSON.stringify({ error: 'Insufficient stock for BPC-157 10mg' }), { status: 400 });
        return { data: null, error: { message: 'Edge Function returned a non-2xx status code', context: resp } };
      }
      const lines = body.items.map(i => {
        const p = state.tables.products.find(x => x.sku === i.sku);
        return { product_id: p.id, sku: p.sku, name: p.name, format: 'vial', unit_price: p.price, price: p.price, qty: i.qty, vials: i.qty };
      });
      const subtotal = lines.reduce((a, l) => a + l.price * l.qty, 0);
      const order_number = 'W-' + (++seq);
      state.tables.store_orders.push({ id: 'u' + seq, order_number, status: 'awaiting_payment', created_at: new Date().toISOString(),
        email: '', ship_name: body.ship.name, address1: body.ship.address1, city: body.ship.city, state: body.ship.state,
        zip: body.ship.zip, payment_method: body.payment_method, items: lines, subtotal, shipping: 10, total: subtotal + 10 });
      return { data: { order_number, subtotal, discount: 0, shipping: 10, total: subtotal + 10 }, error: null };
    },
  };

  const client = {
    functions,
    from: (t) => new Q(t),
    auth: {
      getSession: async () => ({ data: { session: state.session } }),
      signInWithPassword: async ({ email, password }) => {
        if (email === 'admin@test.dev' && password === 'pw') {
          state.session = { user: { email } };
          return { data: { session: state.session }, error: null };
        }
        return { data: null, error: { message: 'Invalid login credentials' } };
      },
      signOut: async () => { state.session = null; return { error: null }; },
    },
  };
  window.supabase = { createClient: () => client };
})();
"""

results = []

def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))


def new_page(browser, dialogs):
    ctx = browser.new_context(viewport={"width": 1280, "height": 900})
    ctx.add_init_script("window.__opened=[]; window.open=(u)=>{window.__opened.push(u); return null;};")
    page = ctx.new_page()
    page.on("dialog", lambda d: (dialogs.append(d.message), d.accept()))
    page.on("pageerror", lambda e: dialogs.append("PAGEERROR: " + str(e)))
    page.route("https://cdn.jsdelivr.net/**", lambda r: r.fulfill(
        status=200, content_type="application/javascript", body=STUB))
    page.route("https://**/*.supabase.co/**", lambda r: r.abort())
    return ctx, page


def fill_valid_order(page):
    page.click("text=Place an Order")
    page.wait_for_selector("#cv-order-modal")
    page.select_option("#cv-ord-sku", "BPC10")
    page.fill("#cv-ord-qty", "2")
    page.click("#cv-order-modal button:text-is('Add')")
    page.fill("#cv-ship-name", "Test Customer")
    page.fill("#cv-ship-addr", "1 Main St")
    page.fill("#cv-ship-city", "Springfield")
    page.fill("#cv-ship-state", "IL")
    page.fill("#cv-ship-zip", "62701")


def customer_tests(browser):
    print("\n== Customer checkout ==")
    dialogs = []
    ctx, page = new_page(browser, dialogs)
    page.goto(APP)
    page.wait_for_selector("text=Place an Order")

    # 1. Missing policy agreement is rejected before any write
    fill_valid_order(page)
    page.select_option("#cv-pay", "venmo")
    page.click("text=Send via WhatsApp")
    page.wait_for_timeout(300)
    check("rejects send without policy agreement",
          any("agree" in d for d in dialogs), dialogs)
    check("no order saved when not agreed",
          not any(c["table"] == "fn:create-order" for c in page.evaluate("window.__stub.calls")))

    # 2. Missing payment method is rejected before any write
    dialogs.clear()
    page.check("#cv-agree")
    page.select_option("#cv-pay", "")
    page.click("text=Send via WhatsApp")
    page.wait_for_timeout(300)
    check("rejects send without payment method",
          any("payment method" in d for d in dialogs), dialogs)
    check("no order saved without payment method",
          not any(c["table"] == "fn:create-order" for c in page.evaluate("window.__stub.calls")))

    # 3. create-order failure: alert shows the server's reason, no WhatsApp window opened
    dialogs.clear()
    page.evaluate("window.__stub.failInsert = true")
    page.select_option("#cv-pay", "zelle")
    page.click("text=Send via WhatsApp")
    page.wait_for_timeout(400)
    opened = page.evaluate("window.__opened")
    check("alerts when create-order fails",
          any("could not save your order" in d for d in dialogs), dialogs)
    check("alert includes the server's reason",
          any("Insufficient stock for BPC-157 10mg" in d for d in dialogs), dialogs)
    check("does not open WhatsApp when create-order fails", len(opened) == 0, opened)
    page.evaluate("window.__stub.failInsert = false")

    # 4. Success path: row written with expected shape, message carries the ref
    dialogs.clear()
    page.evaluate("window.__stub.calls.length = 0")
    page.click("text=Send via WhatsApp")
    page.wait_for_timeout(400)
    stub = page.evaluate("window.__stub")
    invokes = [c for c in stub["calls"] if c["table"] == "fn:create-order"]
    check("exactly one create-order call on success", len(invokes) == 1, len(invokes))
    if invokes:
        body = invokes[0]["payload"]
        check("sends payment method", body.get("payment_method") == "zelle", body)
        check("sends items as sku+qty only (no browser prices)",
              body.get("items") == [{"sku": "BPC10", "qty": 2}], body)
        check("sends address", body["ship"].get("city") == "Springfield" and body["ship"].get("zip") == "62701", body)
        check("sends no email (optional)", "email" not in body, body)
    check("no direct store_orders insert from the browser",
          not any(c["table"] == "store_orders" and c["op"] == "insert" for c in stub["calls"]))
    opened = page.evaluate("window.__opened")
    check("opens WhatsApp after successful save", len(opened) == 1 and "wa.me" in opened[0], opened)
    if opened:
        check("WhatsApp message includes order # and payment",
              "Order %23" in opened[0] or "Order #" in opened[0] or "Order%20%23" in opened[0] or "Order" in opened[0]
              and "Payment" in opened[0], opened[0][:200])
        msg = urllib.parse.unquote(opened[0])
        check("WhatsApp message uses the server's W- ref and total",
              "Order #: W-" in msg and "Total: $90" in msg, msg[:300])
    check("no uncaught page errors", not any(d.startswith("PAGEERROR") for d in dialogs), dialogs)
    ctx.close()


def admin_tests(browser):
    print("\n== Admin: store orders in Orders list ==")
    dialogs = []
    ctx, page = new_page(browser, dialogs)
    # seed a storefront order directly, as if checkout had run
    page.goto(APP)
    page.wait_for_selector("text=Place an Order")
    # login as admin (customer view -> login -> reload data)
    page.add_init_script("""window.__seed = [{
        id: 1, order_number: 'W-TEST1', ship_name: 'Ada', address1: '9 Elm', city: 'Austin', state: 'TX',
        zip: '73301', payment_method: 'venmo', items: [{name:'BPC-157 10mg', sku:'BPC10', qty:1, price:40}],
        subtotal: 40, shipping: 10, total: 50, status: 'awaiting_payment', created_at: '2026-12-01T10:00:00Z' },
      { id: 2, order_number: 'LC-1001', ship_name: 'Legacy', address1: '1 Old', city: 'X', state: 'XX', zip: '00000',
        payment_method: 'venmo', items: [{ name: 'RETA10', sku: 'RETA10', qty: 1 }],
        subtotal: 95, shipping: 9.5, total: 104.5, status: 'delivered', created_at: '2026-08-15T21:29:50Z' }];""")
    page.goto(APP.replace("index.html", "index.html?admin=1"))
    page.wait_for_selector("#login-email")
    page.fill("#login-email", "admin@test.dev")
    page.fill("#login-pass", "wrong")
    page.click("#login-btn")
    page.wait_for_selector("#login-error:has-text('Invalid')")
    check("bad password shows error", True)
    page.fill("#login-pass", "pw")
    page.click("#login-btn")
    page.wait_for_selector("#app", state="attached")
    page.wait_for_function("document.getElementById('login-screen') === null")
    # Dashboard metrics must not show NaN, and LC- legacy rows must be hidden
    dash = page.inner_text("#content")
    check("dashboard shows no NaN values", "NaN" not in dash, dash[:300])
    check("LC- legacy store rows are not loaded", page.evaluate("DB.orders().every(o => o.ref !== 'LC-1001')"))
    page.click("nav >> text=Orders")
    page.wait_for_timeout(300)
    body = page.inner_text("#content")
    check("admin sees storefront order W-TEST1 in Orders", "W-TEST1" in body, body[:300])
    check("store order mapped to 'pending' (awaiting_payment)", "pending" in body.lower(), body[:300])

    # Status change to 'shipped' should write status to store_orders, not orders
    dialogs.clear()
    page.evaluate("window.__stub.calls.length = 0")
    page.evaluate("""() => {
        const o = DB.orders().find(x => x._store);
        o.status = 'shipped';
        DB.saveOrders(DB.orders());
    }""")
    page.wait_for_timeout(400)
    calls = page.evaluate("window.__stub.calls")
    upd = [c for c in calls if c["table"] == "store_orders" and c["op"] == "update"]
    check("status change writes store_orders.status = shipped",
          len(upd) == 1 and upd[0]["payload"] == {"status": "shipped"}, calls)
    check("status change does not write legacy orders table",
          not any(c["table"] == "orders" for c in calls), calls)
    stored = page.evaluate("window.__stub.tables.store_orders[0].status")
    check("store row status is now 'shipped' in backend", stored == "shipped", stored)

    # Unrelated save must not rewrite store statuses
    page.evaluate("window.__stub.calls.length = 0")
    page.evaluate("DB.saveOrders(DB.orders())")
    page.wait_for_timeout(300)
    calls = page.evaluate("window.__stub.calls")
    check("unrelated save does not rewrite store status",
          not any(c["table"] == "store_orders" for c in calls), calls)

    # Edit and delete of store orders are blocked
    dialogs.clear()
    page.evaluate("editOrder(DB.orders().find(x => x._store).id)")
    check("editing a store order is blocked with a message",
          any("Storefront orders can only be changed" in d for d in dialogs), dialogs)
    dialogs.clear()
    page.evaluate("deleteOrder(DB.orders().find(x => x._store).id)")
    check("deleting a store order is blocked with a message",
          any("cannot be deleted" in d for d in dialogs), dialogs)
    check("store order still present after blocked delete",
          page.evaluate("DB.orders().filter(x => x._store).length") == 1)

    # Legacy orders still work: create a plain order via saveOrders and confirm it hits `orders`
    page.evaluate("window.__stub.calls.length = 0")
    page.evaluate("""() => DB.saveOrders([...DB.orders(), {id: 555, ref:'S-1', type:'supplier', party:'X',
                      date:'2026-12-02', status:'pending', notes:'', items:[]}])""")
    page.wait_for_timeout(300)
    calls = page.evaluate("window.__stub.calls")
    check("legacy order save writes to orders table",
          any(c["table"] == "orders" for c in calls), calls)
    check("legacy save does not touch store_orders",
          not any(c["table"] == "store_orders" for c in calls), calls)
    check("no uncaught page errors (admin)", not any(d.startswith("PAGEERROR") for d in dialogs), dialogs)
    ctx.close()


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            customer_tests(browser)
            admin_tests(browser)
        finally:
            browser.close()
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    sys.exit(1 if failed else 0)
