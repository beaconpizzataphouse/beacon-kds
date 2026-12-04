/* ================================================================
   BEACON KDS — ORDER DATA SOURCE
   ----------------------------------------------------------------
   THIS IS THE ONE FILE that talks to the outside world.

   Two sources:
   - DEMO orders (below) so the display can be tried out with no
     setup. fetchOrders() returns them; "Reset demo" reseeds them.
   - ONLINE orders — paid orders from the customer ordering site.
     They live in the Cloudflare Worker's KV store; the KDS polls
     GET /orders?since=<ISO> (fetchOnlineOrders) and app.js merges
     new ones onto the board. The Worker is the only thing that
     talks to Square — the KDS never sees a card or a credential.

   Every order, from either source, is shaped like this:

     {
       id: "ord-214",            // unique id (online orders: "online-<orderId>")
       number: 214,              // order number shown on the ticket
       name: "Mike R.",          // customer name, or "Table 4"
       type: "takeout",          // "takeout" | "dine-in"
       placedAt: 1732312345678,  // epoch ms the order was placed
       items: [
         { qty: 1, size: "16\"", name: "Classic Pepperoni", price: 22.95,
           category: "pizza", mods: ["Extra cheese", "Well done"] },
         { qty: 1, size: "",  name: "Boneless Wings 10", price: 13.99,
           category: "wings", mods: ["BBQ", "Extra ranch"] }
       ]
     }

   Online orders also carry `paid: true`, `pickupTime`
   ("Tue Dec 2 at 5:30 PM"), and each item may carry `detail`
   (the full spec line — toppings/halves, flavor + celery +
   sauce, add-ins) and `notes`, which the ticket renders under
   the item. For online items `mods` is empty on purpose: the
   detail already contains the modifier names, so showing both
   would print the same toppings twice.

   The demo orders below use the REAL Beacon menu, taken from the
   Square catalog export (square-catalog-2026-11-21.csv, 351 active
   items): real specialty pizzas in the real sizes (12"/16"/18"
   plus GF 10" cauliflower crust), real sandwiches, wings, pastas,
   salads, sides and drinks, with real Square prices. Prices are
   stored on each item (the future order screen will need them);
   the kitchen tickets themselves don't show prices.

   CATEGORIES — every item carries one of:
     "pizza" | "wings" | "sandwich" | "pasta" | "salad" | "side" |
     "soup" | "dessert" | "drink"
   The category drives the two kitchen stations: the main monitor
   shows everything, the second monitor shows everything EXCEPT
   pizzas. When Square is wired in, map each Square line item to
   a category here. An item with no category (or an unknown one)
   is treated as NOT a pizza, so it shows on both screens —
   nothing is ever hidden by a missing category.
   ================================================================ */

window.KDS_DATA = (function () {
  "use strict";

  var MIN = 60 * 1000;

  /* Demo orders. placedAt is relative to page load so the demo
     always shows a realistic mix: fresh, getting old, and late.
     Items, sizes and prices are the real Beacon menu from the
     Square catalog export (2026-11-21). Every order has at least
     one non-pizza item, so all six tickets also show on the
     no-pizza station (with the pizza lines hidden). */
  function buildDemoOrders() {
    var now = Date.now();
    return [
      {
        id: "ord-214", number: 214, name: "Mike R.", type: "takeout",
        placedAt: now - 2 * MIN,
        items: [
          { qty: 1, size: "16\"", name: "Classic Pepperoni", price: 22.95, category: "pizza", mods: [] },
          { qty: 1, size: "", name: "Boneless Wings 10", price: 13.99, category: "wings", mods: ["BBQ", "Extra ranch"] }
        ]
      },
      {
        id: "ord-213", number: 213, name: "Table 4", type: "dine-in",
        placedAt: now - 6 * MIN,
        items: [
          { qty: 1, size: "12\"", name: "Beacon Supreme", price: 25.95, category: "pizza", mods: [] },
          { qty: 1, size: "", name: "Salad Bar — Single Serve", price: 9.99, category: "salad", mods: ["Ranch on side"] }
        ]
      },
      {
        id: "ord-212", number: 212, name: "Sarah K.", type: "takeout",
        placedAt: now - 11 * MIN,
        items: [
          { qty: 1, size: "18\"", name: "Jibe", price: 29.95, category: "pizza", mods: ["Well done"] },
          { qty: 1, size: "", name: "Garlic Cheesy Bread", price: 12.99, category: "side", mods: [] }
        ]
      },
      {
        id: "ord-211", number: 211, name: "Table 7", type: "dine-in",
        placedAt: now - 14 * MIN,
        items: [
          { qty: 1, size: "16\"", name: "Hawaiian", price: 24.95, category: "pizza", mods: [] },
          { qty: 1, size: "12\"", name: "Tree Hugger", price: 20.95, category: "pizza", mods: ["No onions"] },
          { qty: 1, size: "", name: "Potato Skins", price: 12.99, category: "side", mods: [] }
        ]
      },
      {
        id: "ord-210", number: 210, name: "Dave P.", type: "takeout",
        placedAt: now - 19 * MIN,
        items: [
          { qty: 1, size: "16\"", name: "BBQ Chicken", price: 26.95, category: "pizza", mods: [] },
          { qty: 1, size: "", name: "Bone-in Wings", price: 18.99, category: "wings", mods: ["Buffalo", "Extra hot"] }
        ]
      },
      {
        id: "ord-209", number: 209, name: "Table 2", type: "dine-in",
        placedAt: now - 26 * MIN,
        items: [
          { qty: 1, size: "GF 10\"", name: "Build Your Own", price: 15.95, category: "pizza", mods: ["Pepperoni", "Mushroom", "Extra cheese"] },
          { qty: 1, size: "", name: "Beacon Prime Dip", price: 16.99, category: "sandwich", mods: [] }
        ]
      }
    ];
  }

  /* ---------- stations (two kitchen monitors) ---------- */

  // Only an explicit "pizza" category hides an item from the
  // no-pizza screen. Missing/unknown category -> shows everywhere.
  function isPizzaItem(item) {
    return !!(item && item.category === "pizza");
  }

  // The items of one order that belong on a station's screen.
  // "all" shows everything; "nopizza" shows only non-pizza items,
  // so a pizza + wings ticket shows just the wings there.
  function stationItems(order, station) {
    if (!order || !Array.isArray(order.items)) return [];
    if (station !== "nopizza") return order.items;
    return order.items.filter(function (it) { return !isPizzaItem(it); });
  }

  // Whether a ticket has anything to show on a station at all.
  // A pizza-only ticket has nothing on the no-pizza screen.
  function stationHasItems(order, station) {
    return stationItems(order, station).length > 0;
  }

  /* ---------- online orders (Cloudflare Worker) ---------- */

  var WORKER_URL = "https://beacon-order-api.beaconpizzataphouse.workers.dev";
  var POLL_MS = 15000; // poll every 15s (same cadence as the clock tick)

  // The ordering site's cart categories are plural-ish
  // ("sandwiches", "soups", "apps"); the KDS uses the singular
  // set. Only "pizza" matters for the station filter, but mapping
  // keeps the board data consistent.
  var SITE_CATEGORY = {
    pizza: "pizza", wings: "wings", sandwiches: "sandwich",
    pasta: "pasta", soups: "soup", salad: "salad",
    apps: "side", desserts: "dessert", drinks: "drink"
  };
  function mapCategory(siteCat) {
    return SITE_CATEGORY[siteCat] || siteCat || "";
  }

  // The number shown on the ticket. The Worker stores the
  // customer-facing order number ("number"); older orders only
  // have the unique orderId ("web-<device>-<number>" or "101"),
  // so fall back to the trailing digits of that.
  function onlineOrderNumber(o) {
    if (o && Number.isInteger(o.number)) return o.number;
    var m = o && o.orderId ? String(o.orderId).match(/(\d+)\s*$/) : null;
    return m ? parseInt(m[1], 10) : 0;
  }

  /* A Worker order item -> a KDS ticket line. The site's `detail`
     is the complete human spec for the line (toppings/halves for
     a pizza, flavor + celery + sauce for wings, add-ins for a
     sandwich) — it already contains the modifier names, so `mods`
     stays empty and the ticket shows one clear spec line instead
     of the same toppings twice. */
  function mapOnlineItem(it) {
    it = it || {};
    return {
      qty: it.qty || 1,
      size: it.size || "",
      name: it.name || "Item",
      price: (typeof it.priceCents === "number") ? it.priceCents / 100 : 0,
      category: mapCategory(it.category),
      mods: [],
      detail: it.detail || "",
      notes: it.notes || ""
    };
  }

  /* A Worker paid order -> a KDS order. The id is prefixed so it
     can never collide with a demo ("ord-…") or manual
     ("ord-local-…") order id. */
  function mapOnlineOrder(o) {
    o = o || {};
    var placedAt = Date.parse(o.createdAt);
    if (isNaN(placedAt)) placedAt = Date.now();
    return {
      id: "online-" + String(o.orderId || ("web-" + placedAt)),
      number: onlineOrderNumber(o),
      name: o.customerName || "Online order",
      /* POS orders carry their real type/paid state (Vince, Dec 4 2026):
         dine-in shows DINE-IN, pickup shows TAKEOUT, and an unpaid POS
         order shows no PAID badge. Online orders have no type (takeout)
         and no paid field — they prove payment with paymentId. */
      type: o.type === "dine-in" ? "dine-in" : "takeout",
      placedAt: placedAt,
      items: (Array.isArray(o.items) ? o.items : []).map(mapOnlineItem),
      pickupTime: o.pickupTime || "",
      paid: o.paid === true || !!o.paymentId,
      paymentId: o.paymentId || "",
      employee: (typeof o.employee === "string" && o.employee) || ""
    };
  }

  /* Poll the Worker for paid orders created after `sinceIso`.
     Resolves to { orders: [KDS orders], latestCreatedAt } or
     null when the Worker can't be reached or answers badly —
     the caller treats null as "offline" and keeps the board. */
  function fetchOnlineOrders(sinceIso) {
    var since = sinceIso || "1970-01-01T00:00:00.000Z";
    var p;
    try {
      p = fetch(WORKER_URL + "/orders?since=" + encodeURIComponent(since));
    } catch (e) {
      return Promise.resolve(null); // no fetch at all -> offline
    }
    return p
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (data) {
        if (!data || !data.ok || !Array.isArray(data.orders)) {
          throw new Error("bad response");
        }
        var latest = since;
        data.orders.forEach(function (o) {
          if (o.createdAt && o.createdAt > latest) latest = o.createdAt;
        });
        return { orders: data.orders.map(mapOnlineOrder), latestCreatedAt: latest };
      })
      .catch(function () { return null; });
  }

  /* First poll of a fresh board: today's orders only, from local
     midnight. Older paid orders are already bumped (or abandoned)
     and must not flood the board. */
  function initialOnlineSinceIso() {
    var d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }

  /* The app's only entry point for order data. Returns a Promise
     that resolves to an array of orders (newest first). Later
     this will await the Square Orders API instead. */
  function fetchOrders() {
    return Promise.resolve(buildDemoOrders());
  }

  return {
    fetchOrders: fetchOrders,
    fetchOnlineOrders: fetchOnlineOrders,
    initialOnlineSinceIso: initialOnlineSinceIso,
    mapOnlineOrder: mapOnlineOrder,
    mapOnlineItem: mapOnlineItem,
    onlineOrderNumber: onlineOrderNumber,
    mapCategory: mapCategory,
    WORKER_URL: WORKER_URL,
    POLL_MS: POLL_MS,
    buildDemoOrders: buildDemoOrders,
    isPizzaItem: isPizzaItem,
    stationItems: stationItems,
    stationHasItems: stationHasItems
  };
})();
