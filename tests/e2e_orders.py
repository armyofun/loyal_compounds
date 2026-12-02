"""
Checks for order id / reference handling and stock restoration on order delete in app.js.
Uses the same in-memory Supabase stub as e2e_checkout.py, so no real rows are written.
"""
import sys, pathlib
from playwright.sync_api import sync_playwright

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from e2e_checkout import STUB, APP, check, results  # noqa: E402

# Admin login, with one storefront order seeded (store rows get negative synthetic ids)
SEED = """window.__seed = [{
    id: 1, order_number: 'W-TEST1', ship_name: 'Ada', address1: '9 Elm', city: 'Austin', state: 'TX',
    zip: '73301', payment_method: 'venmo', items: [{name:'BPC-157 10mg', sku:'BPC10', qty:1, price:40}],
    subtotal: 40, shipping: 10, total: 50, status: 'awaiting_payment', created_at: '2026-12-01T10:00:00Z' }];"""


def open_admin(browser, dialogs):
    ctx = browser.new_context(viewport={"width": 1280, "height": 900})
    page = ctx.new_page()
    page.on("dialog", lambda d: (dialogs.append(d.message), d.accept()))
    page.on("pageerror", lambda e: dialogs.append("PAGEERROR: " + str(e)))
    page.route("https://cdn.jsdelivr.net/**", lambda r: r.fulfill(
        status=200, content_type="application/javascript", body=STUB))
    page.route("https://**/*.supabase.co/**", lambda r: r.abort())
    page.add_init_script(SEED)
    page.goto(APP.replace("index.html", "index.html?admin=1"))
    page.wait_for_selector("#login-email")
    page.fill("#login-email", "admin@test.dev")
    page.fill("#login-pass", "pw")
    page.click("#login-btn")
    page.wait_for_function("document.getElementById('login-screen') === null")
    page.wait_for_function("DB.orders().some(x => x._store)")
    return ctx, page


def stock(page, sku="BPC10"):
    return page.evaluate(f"DB.products().find(p => p.sku === '{sku}').qty")


def order_tests(browser):
    print("\n== Order ids, references and stock on delete ==")
    dialogs = []
    ctx, page = open_admin(browser, dialogs)

    # 1. Row id: with only storefront orders present (negative ids), the next id is 1, never 0
    nid = page.evaluate("DB.nextId(DB.orders())")
    check("next row id is 1 when only storefront orders exist", nid == 1, nid)
    check("storefront order has a negative synthetic id",
          page.evaluate("DB.orders().find(x => x._store).id") < 0)

    # 2. Reference numbering is unchanged: first customer ref is C-0001 when none exist
    check("first customer ref is C-0001 with no existing C- refs",
          page.evaluate("nextOrderRef('C')") == "C-0001")

    # 3. Create a manual customer order with a real id and the next ref
    page.evaluate("window.__stub.calls.length = 0")
    page.evaluate("""() => {
        const ords = DB.orders();
        DB.saveOrders([...ords, {
            id: DB.nextId(ords), ref: nextOrderRef('C'), type: 'customer', party: 'Test Buyer',
            date: '2026-12-02', status: 'pending', notes: '',
            items: [{ name: 'BPC-157 10mg', sku: 'BPC10', qty: 3, price: 40 }] }]);
    }""")
    page.wait_for_timeout(300)
    manual = page.evaluate("DB.orders().find(x => x.ref === 'C-0001')")
    check("manual order saved with ref C-0001", manual is not None)
    check("manual order has positive row id", manual and manual["id"] == 1, manual and manual["id"])
    check("manual order row written to orders table",
          any(c["table"] == "orders" and c["op"] in ("insert", "upsert")
              for c in page.evaluate("window.__stub.calls")))
    check("next customer ref advances to C-0002", page.evaluate("nextOrderRef('C')") == "C-0002")

    # 4. Ship it: stock 20 -> 17
    before = stock(page)
    page.evaluate("quickStatusChange(1, 'shipped')")
    page.wait_for_timeout(300)
    check("shipping the order takes 3 from stock", stock(page) == before - 3, (before, stock(page)))

    # 5. Delete the shipped order: stock returns 17 -> 20 and the order is removed
    dialogs.clear()
    page.evaluate("deleteOrder(1)")
    page.wait_for_timeout(300)
    check("deleting a shipped order returns its items to stock", stock(page) == before,
          (before, stock(page)))
    check("deleted order is removed", page.evaluate("DB.orders().every(x => x.ref !== 'C-0001')"))
    stub_qty = page.evaluate("window.__stub.tables.products[0].qty")
    check("returned stock is persisted to the products table", stub_qty == before, stub_qty)
    check("no uncaught page errors (delete)", not any(d.startswith("PAGEERROR") for d in dialogs), dialogs)

    # 6. Deleting a pending (never shipped) order does not change stock
    page.evaluate("""() => {
        const ords = DB.orders();
        DB.saveOrders([...ords, {
            id: DB.nextId(ords), ref: nextOrderRef('S'), type: 'customer', party: 'Pending Buyer',
            date: '2026-12-02', status: 'pending', notes: '',
            items: [{ name: 'BPC-157 10mg', sku: 'BPC10', qty: 5, price: 40 }] }]);
    }""")
    page.wait_for_timeout(200)
    pending_id = page.evaluate("DB.orders().find(x => x.party === 'Pending Buyer').id")
    before = stock(page)
    page.evaluate(f"deleteOrder({pending_id})")
    page.wait_for_timeout(200)
    check("deleting a pending order leaves stock unchanged", stock(page) == before, (before, stock(page)))
    check("pending order was removed", page.evaluate(f"DB.orders().every(x => x.id !== {pending_id})"))

    # 7. Storefront order still cannot be deleted
    dialogs.clear()
    page.evaluate("deleteOrder(DB.orders().find(x => x._store).id)")
    check("storefront order still blocked from delete",
          any("cannot be deleted" in d for d in dialogs), dialogs)
    ctx.close()


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            order_tests(browser)
        finally:
            browser.close()
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    sys.exit(1 if failed else 0)
