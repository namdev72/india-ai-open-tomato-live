const $ = (selector) => document.querySelector(selector);
const svgNS = "http://www.w3.org/2000/svg";
const MAP_ZOOM = 14;
const TILE_SIZE = 256;
const MAP_CENTER = { lat: 12.9716, lng: 77.5946 };

const state = {
  actors: null,
  orders: [],
  routeOrderIds: [],
  order: null,
  rider: null,
  restaurant: null,
  customer: null,
  secondaryCustomer: null,
  offer: null,
  isHealthy: false,
  isRunning: false,
  demoMode: false,
  phase: "idle",
  riderLocation: null,
  restaurantLocation: MAP_CENTER,
  tripProgress: 0,
  trackingController: null,
  pingTimer: null,
  mapTileKey: "",
  supportBusy: false
};

async function api(path, options = {}) {
  const headers = {
    ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    ...(options.token ? { Authorization: "Bearer " + options.token } : {}),
    ...(options.headers || {})
  };
  const response = await fetch(path, {
    method: options.method || "GET",
    headers,
    cache: "no-store",
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || data?.message || "Request failed (" + response.status + ")");
  return data;
}

function setRunStatus(message, isError = false) {
  const status = $("#run-status");
  status.textContent = message;
  status.classList.toggle("error", isError);
}

function logEvent(title, detail) {
  const list = $("#event-log");
  const empty = list.querySelector(".activity-empty");
  if (empty) empty.remove();
  const row = document.createElement("li");
  const time = document.createElement("time");
  const heading = document.createElement("strong");
  const text = document.createElement("span");
  time.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  heading.textContent = title;
  text.textContent = detail || "";
  row.append(time, heading, text);
  list.prepend(row);
  while (list.children.length > 10) list.lastElementChild.remove();
}

function clearActivity() {
  const list = $("#event-log");
  list.replaceChildren();
  const empty = document.createElement("li");
  empty.className = "activity-empty";
  empty.textContent = "No dispatch events yet.";
  list.append(empty);
}

function statusLabel(status) {
  return String(status || "UNKNOWN").replaceAll("_", " ").toLowerCase().replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function orderShortId(order) {
  return "ORD-" + String(order?.id || "").slice(0, 8).toUpperCase();
}

function activeOrderIds() {
  return state.routeOrderIds.length ? state.routeOrderIds : state.order ? [state.order.id] : [];
}

function updateControls() {
  $("#run-demo").disabled = state.isRunning || !state.isHealthy;
  $("#advance-order").disabled = !state.rider || ["DELIVERED", "CANCELLED"].includes(state.phase) || state.isRunning;
  const supportEnabled = Boolean(state.order && state.customer) && !state.supportBusy;
  $("#support-input").disabled = !supportEnabled;
  $("#send-question").disabled = !supportEnabled;
}

function createOrder(customer, restaurant, itemName, total, delivery, suffix) {
  return api("/api/orders", {
    method: "POST",
    token: customer.token,
    headers: { "Idempotency-Key": "dispatch-" + crypto.randomUUID() + "-" + suffix },
    body: {
      restaurant_id: restaurant.id,
      items: [{ name: itemName, quantity: 1, unit_price: total }],
      total,
      delivery,
      notes: "Leave at the door"
    }
  }).then((order) => {
    order.total = Number(order.total || total);
    order.item = itemName;
    order.restaurant = "Eval Kitchen";
    order.area = "Bengaluru";
    order.restaurant_location = state.restaurantLocation;
    order.delivery = delivery;
    order.eta_minutes = null;
    state.orders.push(order);
    return order;
  });
}

async function setOrderStatus(order, token, status) {
  const result = await api("/api/orders/" + order.id + "/status", { method: "POST", token, body: { status } });
  order.status = result.status || status;
  return result;
}

function routeOrders() {
  return state.routeOrderIds.map((id) => state.orders.find((order) => order.id === id)).filter(Boolean);
}

function renderOrderRows() {
  const list = $("#route-orders");
  list.replaceChildren();
  for (const order of routeOrders()) {
    const row = document.createElement("li");
    row.className = "route-order";
    const detail = document.createElement("div");
    detail.className = "order-detail";
    const code = document.createElement("code");
    code.textContent = orderShortId(order);
    const item = document.createElement("small");
    item.textContent = order.item || "Order item";
    detail.append(code, item);
    const total = document.createElement("strong");
    total.className = "order-total";
    total.textContent = "₹" + Number(order.total || 0).toFixed(2);
    const status = document.createElement("span");
    status.className = "mini-status " + (["PICKED_UP", "DELIVERED"].includes(order.status) ? "status-green" : "status-amber");
    status.textContent = statusLabel(order.status);
    row.append(detail, total, status);
    list.append(row);
  }
}

function setJourney(status) {
  const paymentDone = status !== "PAYMENT_PENDING";
  const kitchenDone = ["READY", "PICKED_UP", "DELIVERED"].includes(status);
  const riderDone = Boolean(state.rider);
  const deliveryDone = status === "DELIVERED";
  const done = [paymentDone, kitchenDone, riderDone, deliveryDone];
  const activeIndex = deliveryDone ? -1 : status === "PAYMENT_PENDING" || status === "PLACED" ? 0 : status === "ACCEPTED" ? 1 : !state.rider ? 2 : 3;
  document.querySelectorAll(".journey li").forEach((step, index) => {
    step.classList.toggle("done", done[index]);
    step.classList.toggle("active", index === activeIndex);
  });
  const deliveryCopy = document.querySelector('[data-step="delivery"] small');
  deliveryCopy.textContent = status === "PICKED_UP" ? "Rider is moving" : deliveryDone ? "Handoff confirmed" : "Confirm handoff";
}

function renderRoute(snapshot) {
  if (snapshot?.order?.status && state.order) {
    state.phase = snapshot.order.status;
    const current = state.orders.find((item) => item.id === state.order.id);
    if (current) {
      current.status = snapshot.order.status;
      if (snapshot.order.total !== undefined) current.total = Number(snapshot.order.total);
      if (snapshot.order.delivery) current.delivery = snapshot.order.delivery;
      if (snapshot.order.restaurant) current.restaurant_location = snapshot.order.restaurant;
      if (snapshot.eta_minutes !== undefined) current.eta_minutes = snapshot.eta_minutes;
    }
  }
  const routeSize = activeOrderIds().length;
  const terminal = ["DELIVERED", "CANCELLED"].includes(state.phase);
  $("#active-count").textContent = terminal ? "0" : String(routeSize);
  $("#active-caption").textContent = terminal ? "Route complete" : state.order ? statusLabel(state.phase) + " · shared route" : "No active delivery";
  $("#rider-summary").textContent = state.rider?.name || "Waiting for match";
  $("#rider-caption").textContent = state.rider ? "Capacity reserved for this route" : "Offers reserve rider capacity";
  const eta = snapshot?.eta_minutes ?? state.order?.eta_minutes;
  $("#eta-summary").textContent = eta === null || eta === undefined ? "—" : Number(eta) + " min";
  $("#stream-summary").textContent = state.trackingController ? "SSE tracking connected" : "Tracking is idle";
  $("#route-empty").hidden = Boolean(state.order);
  $("#route-content").hidden = !state.order;
  $("#map-empty").hidden = Boolean(state.order);
  $("#map-live-card").hidden = !state.order;
  const statusPill = $("#map-status");
  const currentLabel = state.order ? statusLabel(state.phase) : "Waiting";
  statusPill.textContent = currentLabel;
  statusPill.className = "status-pill" + (state.phase === "CANCELLED" ? " status-red" : state.rider && !terminal ? " status-green" : "");
  $("#route-status").textContent = currentLabel;
  $("#route-status").className = "status-pill" + (state.rider && !terminal ? " status-green" : "");
  if (state.order) {
    $("#route-code").textContent = state.offer?.batch_id ? "BATCH-" + state.offer.batch_id.slice(0, 8).toUpperCase() : orderShortId(state.order);
    $("#route-rider").textContent = state.rider?.name || "Waiting for match";
    $("#queue-count").textContent = String(routeSize);
    $("#map-live-order").textContent = routeSize + (routeSize === 1 ? " order · " : " orders · ") + statusLabel(state.phase);
    $("#map-live-rider").textContent = state.rider ? state.rider.name + " · rider position updating" : "Waiting for rider assignment";
    $("#advance-order").textContent = state.phase === "PICKED_UP" ? "Confirm delivery" : state.phase === "DELIVERED" ? "Delivered" : "Confirm pickup";
    $("#route-note").textContent = state.phase === "PICKED_UP"
      ? "Rider location and ETA refresh from five-second pings."
      : terminal ? "This route is complete. Rider capacity has been released."
        : "Both orders are assigned together and keep separate status records.";
    renderOrderRows();
    setJourney(state.phase);
  }
  renderMap();
  updateControls();
}

function svgElement(name, attrs = {}) {
  const element = document.createElementNS(svgNS, name);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  return element;
}

function worldPixel(point) {
  return worldPixelZoom(point, MAP_ZOOM);
}

function worldPixelZoom(point, zoom) {
  const scale = TILE_SIZE * 2 ** zoom;
  const lat = Math.max(-85, Math.min(85, Number(point.lat)));
  const sin = Math.sin(lat * Math.PI / 180);
  return {
    x: (Number(point.lng) + 180) / 360 * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale
  };
}

function mapReference() {
  const points = [];
  if (state.restaurantLocation) points.push(state.restaurantLocation);
  for (const order of routeOrders()) if (order.delivery) points.push(order.delivery);
  if (!points.length) return MAP_CENTER;
  return {
    lat: points.reduce((sum, point) => sum + Number(point.lat), 0) / points.length,
    lng: points.reduce((sum, point) => sum + Number(point.lng), 0) / points.length
  };
}

function loadMapTiles(center, width, height) {
  const key = center.lat.toFixed(5) + ":" + center.lng.toFixed(5) + ":" + width + "x" + height;
  if (key === state.mapTileKey || width < 20 || height < 20) return;
  state.mapTileKey = key;
  const centerPixel = worldPixel(center);
  const leftPixel = centerPixel.x - width / 2;
  const topPixel = centerPixel.y - height / 2;
  const firstX = Math.floor(leftPixel / TILE_SIZE);
  const firstY = Math.floor(topPixel / TILE_SIZE);
  const columns = Math.ceil(width / TILE_SIZE) + 1;
  const rows = Math.ceil(height / TILE_SIZE) + 1;
  const worldTiles = 2 ** MAP_ZOOM;
  const layer = $("#map-tiles");
  layer.replaceChildren();
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const rawX = firstX + column;
      const tileX = ((rawX % worldTiles) + worldTiles) % worldTiles;
      const tileY = firstY + row;
      if (tileY < 0 || tileY >= worldTiles) continue;
      const image = document.createElement("img");
      image.alt = "";
      image.draggable = false;
      image.decoding = "async";
      image.src = "https://tile.openstreetmap.org/" + MAP_ZOOM + "/" + tileX + "/" + tileY + ".png";
      image.style.left = (rawX * TILE_SIZE - leftPixel) + "px";
      image.style.top = (tileY * TILE_SIZE - topPixel) + "px";
      image.addEventListener("error", () => image.classList.add("tile-error"), { once: true });
      layer.append(image);
    }
  }
}

function projectPoint(point, centerPixel, width, height) {
  const pixel = worldPixel(point);
  return { x: width / 2 + pixel.x - centerPixel.x, y: height / 2 + pixel.y - centerPixel.y };
}

function renderMap() {
  const viewport = $("#map-viewport");
  const overlay = $("#map-overlay");
  const width = viewport.clientWidth;
  const height = viewport.clientHeight;
  if (!width || !height) return;
  const center = mapReference();
  const centerPixel = worldPixel(center);
  loadMapTiles(center, width, height);
  overlay.setAttribute("viewBox", "0 0 " + width + " " + height);
  overlay.setAttribute("width", String(width));
  overlay.setAttribute("height", String(height));
  overlay.replaceChildren();

  const orders = routeOrders();
  if (!orders.length || !state.restaurantLocation) return;
  const pickup = projectPoint(state.restaurantLocation, centerPixel, width, height);
  const stops = orders.map((order) => projectPoint(order.delivery || state.restaurantLocation, centerPixel, width, height));
  const path = svgElement("path", {
    d: ["M " + pickup.x + " " + pickup.y].concat(stops.map((point) => "L " + point.x + " " + point.y)).join(" "),
    class: "route-line"
  });
  overlay.append(path);

  const pickupGroup = svgElement("g", { transform: "translate(" + pickup.x + " " + pickup.y + ")" });
  pickupGroup.append(svgElement("circle", { r: 13, class: "pickup-halo" }));
  pickupGroup.append(svgElement("circle", { r: 7, class: "pickup-marker" }));
  const pickupText = svgElement("text", { x: 13, y: -11, class: "map-label" });
  pickupText.textContent = "PICKUP";
  pickupGroup.append(pickupText);
  overlay.append(pickupGroup);

  stops.forEach((point, index) => {
    const drop = svgElement("g", { transform: "translate(" + point.x + " " + point.y + ")" });
    drop.append(svgElement("circle", { r: 12, class: "dropoff-halo" }));
    drop.append(svgElement("circle", { r: 7, class: "dropoff-marker" }));
    const label = svgElement("text", { x: 11, y: -10, class: "map-label" });
    label.textContent = "DROP " + (index + 1);
    drop.append(label);
    overlay.append(drop);
  });

  const riderPoint = state.riderLocation ? projectPoint(state.riderLocation, centerPixel, width, height) : pickup;
  const rider = svgElement("g", { transform: "translate(" + riderPoint.x + " " + riderPoint.y + ")", class: "rider-map-marker" });
  rider.append(svgElement("circle", { r: 16, class: "rider-pulse-ring" }));
  rider.append(svgElement("circle", { r: 11, class: "rider-marker" }));
  const riderGlyph = svgElement("text", { x: 0, y: 4, class: "rider-glyph" });
  riderGlyph.textContent = "R";
  rider.append(riderGlyph);
  overlay.append(rider);
}

function resetTracking() {
  if (state.trackingController) state.trackingController.abort();
  if (state.pingTimer) clearInterval(state.pingTimer);
  state.trackingController = null;
  state.pingTimer = null;
  $("#map-feed").textContent = "Waiting for tracking stream";
  $("#stream-summary").textContent = "Tracking is idle";
}

function updateFromSnapshot(snapshot) {
  if (!snapshot?.order || !state.order || snapshot.order.id !== state.order.id) return;
  state.phase = snapshot.order.status;
  const primary = state.orders.find((order) => order.id === state.order.id);
  if (primary) {
    primary.status = snapshot.order.status;
    primary.total = Number(snapshot.order.total ?? primary.total);
    primary.eta_minutes = snapshot.eta_minutes;
    if (snapshot.order.delivery) primary.delivery = snapshot.order.delivery;
    if (snapshot.order.restaurant) state.restaurantLocation = snapshot.order.restaurant;
  }
  if (snapshot.rider?.location) state.riderLocation = snapshot.rider.location;
  if (snapshot.rider) state.rider = { id: snapshot.rider.id, name: snapshot.rider.name };
  renderRoute(snapshot);
  $("#map-feed").textContent = "Updated " + new Date(snapshot.rider?.location?.updated_at || snapshot.order.updated_at || Date.now()).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

function connectTracking() {
  if (!state.order || !state.customer) return;
  if (state.trackingController) state.trackingController.abort();
  const controller = new AbortController();
  state.trackingController = controller;
  $("#map-feed").textContent = "Connecting to SSE…";
  (async () => {
    try {
      const response = await fetch("/api/orders/" + state.order.id + "/track", {
        headers: state.customer.token ? { Authorization: "Bearer " + state.customer.token } : {},
        signal: controller.signal,
        cache: "no-store"
      });
      if (!response.ok || !response.body) throw new Error("Tracking stream returned " + response.status);
      $("#map-feed").textContent = "SSE connected · waiting for location";
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!controller.signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!frame.includes("event: tracking")) continue;
          const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
          if (!data) continue;
          updateFromSnapshot(JSON.parse(data));
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        $("#map-feed").textContent = "Tracking stream offline";
        logEvent("Tracking disconnected", error.message || "The rider stream stopped.");
      }
    }
  })();
}

async function runDispatchDemo() {
  if (!state.isHealthy || state.isRunning) return;
  resetTracking();
  state.isRunning = true;
  state.actors = null;
  state.orders = [];
  state.routeOrderIds = [];
  state.order = null;
  state.rider = null;
  state.restaurant = null;
  state.customer = null;
  state.secondaryCustomer = null;
  state.offer = null;
  state.phase = "idle";
  state.tripProgress = 0;
  state.riderLocation = null;
  state.restaurantLocation = MAP_CENTER;
  state.mapTileKey = "";
  clearActivity();
  $("#route-empty").hidden = false;
  $("#route-content").hidden = true;
  $("#support-answer").textContent = "Waiting for an active order.";
  $("#tool-readout").hidden = true;
  updateControls();
  renderRoute(null);

  try {
    setRunStatus("Creating evaluation riders, kitchen and customers…");
    state.actors = await api("/api/eval/actors", {
      method: "POST",
      body: { riders: 7, restaurants: 1, customers: 2, near: MAP_CENTER, rider_capacity: 2 }
    });
    state.restaurant = state.actors.restaurants[0];
    state.customer = state.actors.customers[0];
    state.secondaryCustomer = state.actors.customers[1];
    logEvent("Actors ready", "7 riders, one kitchen, two customers");

    setRunStatus("Creating two orders and clearing payment…");
    const first = await createOrder(state.customer, state.restaurant, "Basil paneer bowl", 349, { lat: 12.9896, lng: 77.6086 }, "one");
    const second = await createOrder(state.secondaryCustomer, state.restaurant, "Tomato paneer bowl", 329, { lat: 12.9906, lng: 77.6088 }, "two");
    state.order = first;
    await Promise.all([
      api("/api/eval/payments/succeed", { method: "POST", token: state.customer.token, body: { order_id: first.id } }),
      api("/api/eval/payments/succeed", { method: "POST", token: state.secondaryCustomer.token, body: { order_id: second.id } })
    ]);
    first.status = "PLACED";
    second.status = "PLACED";
    logEvent("Payment verified", "Both orders moved to PLACED");

    setRunStatus("Kitchen accepts and marks both orders ready…");
    for (const order of [first, second]) await setOrderStatus(order, state.restaurant.token, "ACCEPTED");
    await setOrderStatus(first, state.restaurant.token, "READY");
    await setOrderStatus(second, state.restaurant.token, "READY");
    logEvent("Orders ready", "Dispatch is searching nearby online riders");

    setRunStatus("Waiting for a route offer…");
    let selectedOffer = null;
    let selectedRider = null;
    for (let attempt = 0; attempt < 20 && !selectedOffer; attempt++) {
      for (const rider of state.actors.riders) {
        const response = await api("/api/riders/" + rider.id + "/offers", { token: rider.token });
        const match = (response.offers || []).find((offer) => (offer.order_ids || [offer.order_id]).includes(first.id));
        if (match) {
          selectedOffer = match;
          selectedRider = rider;
          break;
        }
      }
      if (!selectedOffer) await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (!selectedOffer) throw new Error("No route offer appeared. Check the API, database, Redis and dispatch worker.");

    state.rider = selectedRider;
    state.offer = selectedOffer;
    state.routeOrderIds = selectedOffer.order_ids || [first.id];
    const acceptance = await api("/api/riders/" + state.rider.id + "/offers/" + selectedOffer.offer_id + "/accept", {
      method: "POST",
      token: state.rider.token
    });
    if (!acceptance.accepted) throw new Error("The rider did not accept the route offer.");
    for (const orderId of state.routeOrderIds) {
      const order = state.orders.find((item) => item.id === orderId);
      if (order) order.status = "READY";
    }
    state.phase = "READY";
    state.riderLocation = state.restaurantLocation;
    renderRoute({ order: { id: first.id, status: "READY" }, eta_minutes: 8 });
    connectTracking();
    logEvent("Route assigned", state.routeOrderIds.length + " order(s) assigned to " + state.rider.name);
    setRunStatus("Route assigned. Confirm pickup to start live rider movement.");
  } catch (error) {
    setRunStatus(error.message || "Dispatch demo could not finish.", true);
    logEvent("Dispatch stopped", error.message || "Unknown error");
  } finally {
    state.isRunning = false;
    updateControls();
  }
}

function routePointAt(progress) {
  const points = [state.restaurantLocation, ...routeOrders().map((order) => order.delivery).filter(Boolean)];
  if (points.length < 2) return state.restaurantLocation;
  const scaled = Math.min(1, Math.max(0, progress)) * (points.length - 1);
  const segment = Math.min(points.length - 2, Math.floor(scaled));
  const local = scaled - segment;
  const start = points[segment];
  const end = points[segment + 1];
  return { lat: start.lat + (end.lat - start.lat) * local, lng: start.lng + (end.lng - start.lng) * local };
}

function startLocationPings() {
  if (state.pingTimer) clearInterval(state.pingTimer);
  state.tripProgress = 0;
  state.pingTimer = setInterval(async () => {
    if (state.phase !== "PICKED_UP" || !state.rider) return;
    state.tripProgress = Math.min(1, state.tripProgress + 0.12);
    state.riderLocation = routePointAt(state.tripProgress);
    renderMap();
    try {
      await api("/api/riders/" + state.rider.id + "/location", {
        method: "POST",
        token: state.rider.token,
        body: { ...state.riderLocation, speed_kmh: 22 }
      });
      logEvent("Rider ping", "Location saved · " + Number(state.riderLocation.lat).toFixed(4) + ", " + Number(state.riderLocation.lng).toFixed(4));
    } catch (error) {
      logEvent("Location update failed", error.message || "Rider ping failed");
    }
  }, 5000);
}

async function advanceOrder() {
  if (!state.order || !state.rider || state.isRunning) return;
  state.isRunning = true;
  updateControls();
  try {
    const nextStatus = state.phase === "PICKED_UP" ? "DELIVERED" : "PICKED_UP";
    const orders = routeOrders();
    await Promise.all(orders.map((order) => setOrderStatus(order, state.rider.token, nextStatus)));
    state.phase = nextStatus;
    if (nextStatus === "PICKED_UP") {
      state.riderLocation = state.restaurantLocation;
      startLocationPings();
      logEvent("Pickup confirmed", orders.length + " orders are now moving");
      setRunStatus("Rider is moving. The map and ETA refresh from five-second pings.");
    } else {
      if (state.pingTimer) clearInterval(state.pingTimer);
      state.pingTimer = null;
      state.tripProgress = 1;
      state.riderLocation = routeOrders().at(-1)?.delivery || state.riderLocation;
      logEvent("Delivery complete", "Rider capacity released for the next dispatch");
      setRunStatus("Delivery complete. Run the dispatch demo again to test another route.");
    }
    renderRoute({ order: { id: state.order.id, status: nextStatus }, eta_minutes: nextStatus === "DELIVERED" ? null : 5 });
  } catch (error) {
    setRunStatus(error.message || "Could not update the route.", true);
  } finally {
    state.isRunning = false;
    updateControls();
  }
}

async function askSupport(question) {
  if (!state.order || !state.customer || state.supportBusy || !question.trim()) return;
  state.supportBusy = true;
  updateControls();
  $("#support-answer").textContent = "Checking order and dispatch records…";
  $("#tool-readout").hidden = true;
  try {
    const result = await api("/api/support/ask", {
      method: "POST",
      token: state.customer.token,
      body: { question: question.trim(), order_id: state.order.id }
    });
    $("#support-answer").textContent = result.answer || "The support service returned no answer.";
    const toolNames = {
      get_order_tracking: "Order tracking",
      lookup_store_policy: "Store policy",
      classify_dispatch_delay: "Delay classification",
      get_order_details: "Order items",
      escalate_to_human: "Human handoff"
    };
    const tools = (result.tools_called || []).map((tool) => toolNames[tool] || tool);
    $("#tool-readout").textContent = "Tools: " + (tools.length ? tools.join(" → ") : "none") +
      (result.handoff_id ? " · Open case " + result.handoff_id.slice(0, 8).toUpperCase() : "");
    $("#tool-readout").hidden = false;
  } catch (error) {
    $("#support-answer").textContent = error.message || "Support is unavailable.";
  } finally {
    state.supportBusy = false;
    updateControls();
  }
}

async function checkHealth() {
  const status = $("#api-status");
  try {
    const result = await api("/health");
    state.isHealthy = result.status === "ok";
    state.demoMode = result.mode === "local-demo";
    status.classList.toggle("ready", state.isHealthy);
    status.classList.toggle("error", !state.isHealthy);
    $("#api-status-label").textContent = state.isHealthy ? (state.demoMode ? "Local API connected" : "API connected") : "API unavailable";
    $("#docs-link").hidden = state.demoMode;
    document.querySelector(".docs-inline").hidden = state.demoMode;
    $("#run-demo").disabled = !state.isHealthy;
    setRunStatus(state.demoMode ? "Local evaluation mode · no database or secrets required." : "Ready to create disposable evaluation actors.");
    renderMap();
  } catch {
    state.isHealthy = false;
    status.classList.add("error");
    $("#api-status-label").textContent = "API unavailable";
    $("#run-demo").disabled = true;
    setRunStatus("Start the API to run the dispatch demo.", true);
  }
  updateControls();
}

$("#run-demo").addEventListener("click", runDispatchDemo);
$("#advance-order").addEventListener("click", advanceOrder);
$("#support-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("#support-input");
  const question = input.value.trim();
  if (!question) return;
  input.value = "";
  askSupport(question);
});
document.querySelectorAll("[data-question]").forEach((button) => {
  button.addEventListener("click", () => askSupport(button.dataset.question));
});
$("#clear-activity").addEventListener("click", clearActivity);
window.addEventListener("resize", () => {
  state.mapTileKey = "";
  renderMap();
  simulation.tileKey = "";
  simulation.tileGeneration++;
  fitSimulationMap();
  renderSimulation();
});

const simulation = { timer: null, tick: 0, riders: [], orders: [], duplicates: 0, capacityViolations: 0, started: false, stoppedByUser: false, completionReason: null, tileKey: "", tileZoom: 15, tileStatus: "loading", tileTimeout: null, tileGeneration: 0, center: { lat: 12.9716, lng: 77.5946 }, bounds: null };

function haversineKm(a, b) {
  const rad = (value) => value * Math.PI / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function loadSimulationMapTiles(center) {
  const map = $("#simulation-map");
  if (!map) return;
  const width = map.clientWidth;
  const height = map.clientHeight;
  const key = `${center.lat.toFixed(5)}:${center.lng.toFixed(5)}:${simulation.tileZoom}:${width}x${height}`;
  if (key === simulation.tileKey || width < 20 || height < 20) return;
  const generation = ++simulation.tileGeneration;
  simulation.tileKey = key;
  const tileLayer = map.querySelector(".simulation-map-tiles");
  if (!tileLayer) return;
  tileLayer.replaceChildren();
  tileLayer.classList.remove("tiles-ready");
  map.classList.remove("tiles-loaded");
  simulation.tileStatus = "loading";
  map.dataset.tileStatus = "loading";
  const fallbackLabel = map.querySelector(".simulation-fallback-label");
  if (fallbackLabel) fallbackLabel.textContent = "Modeled schematic · loading real map tiles";
  const centerPixel = worldPixelZoom(center, simulation.tileZoom);
  const leftPixel = centerPixel.x - width / 2;
  const topPixel = centerPixel.y - height / 2;
  const firstX = Math.floor(leftPixel / TILE_SIZE);
  const firstY = Math.floor(topPixel / TILE_SIZE);
  const columns = Math.ceil(width / TILE_SIZE) + 1;
  const rows = Math.ceil(height / TILE_SIZE) + 1;
  const worldTiles = 2 ** simulation.tileZoom;
  let pending = 0;
  let failed = false;
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const rawX = firstX + column;
      const tileX = ((rawX % worldTiles) + worldTiles) % worldTiles;
      const tileY = firstY + row;
      if (tileY < 0 || tileY >= worldTiles) continue;
      pending++;
      const image = document.createElement("img");
      image.alt = "";
      image.draggable = false;
      image.decoding = "async";
      image.style.left = `${rawX * TILE_SIZE - leftPixel}px`;
      image.style.top = `${tileY * TILE_SIZE - topPixel}px`;
      image.addEventListener("load", () => {
        if (generation !== simulation.tileGeneration || key !== simulation.tileKey) return;
        pending--;
        if (pending === 0 && !failed) {
          tileLayer.classList.add("tiles-ready");
          simulation.tileStatus = "ready";
          map.dataset.tileStatus = "ready";
            if (fallbackLabel) fallbackLabel.textContent = "Real map tiles · modeled positions";
            map.classList.add("tiles-loaded");
          renderSimulation();
        }
      }, { once: true });
      image.addEventListener("error", () => {
        if (generation !== simulation.tileGeneration || key !== simulation.tileKey) return;
        failed = true;
        pending--;
        tileLayer.classList.remove("tiles-ready");
        simulation.tileStatus = "fallback";
        map.dataset.tileStatus = "fallback";
        map.classList.remove("tiles-loaded");
        if (fallbackLabel) fallbackLabel.textContent = "Modeled schematic fallback · map tiles unavailable";
        image.remove();
        renderSimulation();
      }, { once: true });
      tileLayer.append(image);
      image.src = `https://tile.openstreetmap.org/${simulation.tileZoom}/${tileX}/${tileY}.png`;
    }
  }
  if (simulation.tileTimeout) clearTimeout(simulation.tileTimeout);
  simulation.tileTimeout = setTimeout(() => {
    if (generation !== simulation.tileGeneration || key !== simulation.tileKey) return;
    if (simulation.tileStatus !== "ready") {
      simulation.tileGeneration++;
      simulation.tileStatus = "fallback";
      map.dataset.tileStatus = "fallback";
      tileLayer.classList.remove("tiles-ready");
      tileLayer.replaceChildren();
      map.classList.remove("tiles-loaded");
      if (fallbackLabel) fallbackLabel.textContent = "Modeled schematic fallback · map tiles unavailable";
      renderSimulation();
    }
  }, 8000);
}

function projectSimulationPoint(point, center) {
  const map = $("#simulation-map");
  if (simulation.tileStatus !== "ready") {
    const bounds = simulation.bounds;
    if (!bounds) return { x: map.clientWidth / 2, y: map.clientHeight / 2 };
    const padding = 34;
    const usableWidth = Math.max(1, map.clientWidth - padding * 2);
    const usableHeight = Math.max(1, map.clientHeight - padding * 2);
    const latSpan = Math.max(0.0001, bounds.maxLat - bounds.minLat);
    const lngSpan = Math.max(0.0001, bounds.maxLng - bounds.minLng);
    return {
      x: padding + (Number(point.lng) - bounds.minLng) / lngSpan * usableWidth,
      y: map.clientHeight - padding - (Number(point.lat) - bounds.minLat) / latSpan * usableHeight
    };
  }
  const width = map.clientWidth;
  const height = map.clientHeight;
  const centerPixel = worldPixelZoom(center, simulation.tileZoom);
  const pointPixel = worldPixelZoom(point, simulation.tileZoom);
  return {
    x: width / 2 + pointPixel.x - centerPixel.x,
    y: height / 2 + pointPixel.y - centerPixel.y
  };
}

function createClientSimulation(orderCount) {
  const center = { lat: 12.9716, lng: 77.5946 };
  simulation.riders = Array.from({ length: 100 }, (_, id) => ({
    id: id + 1,
    capacity: 2,
    active: [],
    peak: 0,
    lat: center.lat + ((id % 10) - 4.5) * 0.0007,
    lng: center.lng + (Math.floor(id / 10) - 4.5) * 0.0007
  }));
  simulation.orders = Array.from({ length: orderCount }, (_, id) => ({
    id: id + 1,
    assigned: null,
    writes: 0,
    deliveredTick: null,
    readyTick: 4,
    delivery: {
      lat: center.lat + ((id % 20) - 9.5) * 0.00065,
      lng: center.lng + (Math.floor(id / 20) - 7.5) * 0.00065
    }
  }));
  const modeledPoints = [...simulation.riders, ...simulation.orders.map((order) => ({ lat: order.delivery.lat, lng: order.delivery.lng }))];
  simulation.bounds = {
    minLat: Math.min(...modeledPoints.map((point) => point.lat)),
    maxLat: Math.max(...modeledPoints.map((point) => point.lat)),
    minLng: Math.min(...modeledPoints.map((point) => point.lng)),
    maxLng: Math.max(...modeledPoints.map((point) => point.lng))
  };
  fitSimulationMap();
  simulation.tick = 0;
  simulation.duplicates = 0;
  simulation.capacityViolations = 0;
  renderSimulation();
  requestAnimationFrame(() => {
    fitSimulationMap();
    renderSimulation();
  });
}

function fitSimulationMap() {
  const map = $("#simulation-map");
  if (!map || !simulation.bounds) return;
  const bounds = simulation.bounds;
  const center = {
    lat: (bounds.minLat + bounds.maxLat) / 2,
    lng: (bounds.minLng + bounds.maxLng) / 2
  };
  const top = worldPixelZoom({ lat: bounds.maxLat, lng: center.lng }, 18);
  const bottom = worldPixelZoom({ lat: bounds.minLat, lng: center.lng }, 18);
  const left = worldPixelZoom({ lat: center.lat, lng: bounds.minLng }, 18);
  const right = worldPixelZoom({ lat: center.lat, lng: bounds.maxLng }, 18);
  const spanX = Math.abs(right.x - left.x);
  const spanY = Math.abs(bottom.y - top.y);
  const widthFit = map.clientWidth ? Math.log2((map.clientWidth * 0.78) / Math.max(1, spanX)) + 18 : 15;
  const heightFit = map.clientHeight ? Math.log2((map.clientHeight * 0.78) / Math.max(1, spanY)) + 18 : 15;
  simulation.tileZoom = Math.max(12, Math.min(19, Math.floor(Math.min(widthFit, heightFit))));
  simulation.center = center;
  simulation.tileKey = "";
}

function stepClientSimulation() {
  const tick = simulation.tick++;
  const center = simulation.center;
  for (const rider of simulation.riders) {
    rider.active = rider.active.filter((trip) => {
      if (trip.finishTick <= tick) {
        trip.order.deliveredTick = tick;
        return false;
      }
      const progress = Math.min(1, (tick - trip.startTick) / (trip.finishTick - trip.startTick));
      rider.lat = center.lat + (trip.order.delivery.lat - center.lat) * progress;
      rider.lng = center.lng + (trip.order.delivery.lng - center.lng) * progress;
      return true;
    });
  }

  for (const order of simulation.orders) {
    if (order.readyTick > tick || order.assigned || order.deliveredTick !== null) continue;
    const candidates = simulation.riders
      .filter((rider) => rider.active.length < rider.capacity)
      .map((rider) => ({ rider, distance: haversineKm(rider, order.delivery) }))
      .sort((a, b) => a.distance - b.distance);
    const selected = candidates[0]?.rider;
    if (!selected) continue;
    order.assigned = selected.id;
    order.writes++;
    if (order.writes > 1) simulation.duplicates++;
    const trip = { order, startTick: tick, finishTick: tick + 4 + ((order.id + selected.id) % 4) };
    selected.active.push(trip);
    selected.peak = Math.max(selected.peak, selected.active.length);
    if (selected.active.length > selected.capacity) simulation.capacityViolations++;
  }
  renderSimulation();
  if (simulation.orders.every((order) => order.deliveredTick !== null)) {
    stopClientSimulation("complete");
  } else if (tick >= 24) {
    stopClientSimulation("timeout");
  }
}

function renderSimulation() {
  const map = $("#simulation-map");
  const assigned = simulation.orders.filter((order) => order.assigned).length;
  const delivered = simulation.orders.filter((order) => order.deliveredTick !== null).length;
  const duplicateCount = simulation.orders.filter((order) => order.writes > 1).length;
  const ready = simulation.orders.filter((order) => !order.assigned && order.deliveredTick === null).length;
  const active = assigned - delivered;
  $("#simulation-time").textContent = `${Math.min(120, simulation.tick * 5)} / 120s`;
  $("#simulation-assigned").textContent = assigned;
  $("#simulation-delivered").textContent = delivered;
  $("#simulation-duplicates").textContent = duplicateCount;
  $("#simulation-capacity").textContent = simulation.capacityViolations;
  $("#simulation-ready-count").textContent = ready;
  $("#simulation-active-count").textContent = active;
  $("#simulation-delivered-count").textContent = delivered;
  const center = simulation.center;
  loadSimulationMapTiles(center);
  const existingDots = map.querySelectorAll(".simulation-rider, .simulation-order");
  existingDots.forEach((dot) => dot.remove());
  for (const rider of simulation.riders) {
    const dot = document.createElement("span");
    dot.className = "simulation-rider " + (rider.active.length >= rider.capacity ? "capacity" : "available");
    const projected = projectSimulationPoint(rider, center);
    dot.style.left = `${projected.x}px`;
    dot.style.top = `${projected.y}px`;
    dot.title = `Rider ${rider.id} · load ${rider.active.length}/${rider.capacity}`;
    dot.setAttribute("aria-label", `Rider ${rider.id}, load ${rider.active.length} of ${rider.capacity}`);
    map.append(dot);
  }
  const orderSample = simulation.orders.slice(0, 90);
  for (const order of orderSample) {
    const dot = document.createElement("span");
    dot.className = "simulation-order " + (order.deliveredTick !== null ? "delivered" : order.assigned ? "assigned" : "ready");
    const projected = projectSimulationPoint(order.delivery, center);
    dot.style.left = `${projected.x}px`;
    dot.style.top = `${projected.y}px`;
    dot.title = `Order ${order.id} · ${order.deliveredTick !== null ? "delivered" : order.assigned ? "assigned/in transit" : "ready"}`;
    dot.setAttribute("aria-label", dot.title);
    map.append(dot);
  }
  const mapCaption = $("#simulation-map-caption");
  if (mapCaption) mapCaption.textContent =
    `Modeled positions are shown. Up to ${orderSample.length} of ${simulation.orders.length} order markers may be displayed; 100 rider markers may overlap or share locations.`;
  const complete = simulation.orders.every((order) => order.deliveredTick !== null);
  if (simulation.timer || (simulation.started && !simulation.stoppedByUser && !simulation.completionReason && !complete)) {
    $("#simulation-status").textContent = "Running model";
  } else if (complete || simulation.completionReason) {
    $("#simulation-status").textContent = simulation.completionReason === "timeout" ? "120s timeout" : "Model complete";
  }
  let stageTitle = "Waiting to start";
  let stageDetail = "Choose 200–300 modeled orders, then start the opt-in client-side run.";
  if (simulation.started && !simulation.stoppedByUser && !simulation.completionReason) {
    stageTitle = ready > 0 ? "Dispatching ready orders" : "Dispatch complete";
    stageDetail = ready > 0
      ? `${ready} ready orders remain; matching nearby available riders while respecting two-order capacity.`
      : `${active} assigned orders are in transit and ${delivered} have been delivered.`;
  } else if (simulation.started && simulation.stoppedByUser) {
    stageTitle = "Model stopped";
    stageDetail = `${assigned} assigned, ${delivered} delivered; captured counts remain visible.`;
  } else if (complete) {
    stageTitle = "Modeled deliveries complete";
    stageDetail = `${delivered} modeled orders delivered; ${duplicateCount} duplicate assignments and ${simulation.capacityViolations} modeled capacity violations.`;
  } else if (simulation.completionReason === "timeout") {
    stageTitle = "120-second model timeout";
    stageDetail = `${delivered} modeled orders delivered, ${ready} remain ready/unassigned, ${active} in transit; ${duplicateCount} duplicate assignments and ${simulation.capacityViolations} modeled capacity violations.`;
  }
  $("#simulation-stage-title").textContent = stageTitle;
  $("#simulation-stage-detail").textContent = stageDetail;
  if (!simulation.started) {
    $("#simulation-result").textContent = "No model run started.";
  } else if (simulation.timer) {
    $("#simulation-result").textContent = "Accelerated browser model running. This is not an API/DB/Redis/worker load test.";
  } else if (simulation.stoppedByUser) {
    $("#simulation-result").textContent = "Model stopped by you. Counters show the model state captured at stop. This is not backend performance evidence.";
  } else if (complete) {
    $("#simulation-result").textContent = "Model complete: browser-only estimates shown. It is not proof of real backend concurrency.";
  } else if (simulation.completionReason === "timeout") {
    $("#simulation-result").textContent = "The 120-second model window ended before every modeled delivery completed. This is not backend performance evidence.";
  }
}

function stopClientSimulation(reason = "user") {
  const wasRunning = Boolean(simulation.timer);
  if (simulation.timer) clearInterval(simulation.timer);
  simulation.timer = null;
  $("#simulation-start").disabled = false;
  $("#simulation-stop").disabled = true;
  $("#simulation-status").textContent = reason === "complete" ? "Model complete" : reason === "timeout" ? "120s timeout" : "Model stopped";
  simulation.stoppedByUser = reason === "user";
  simulation.completionReason = reason === "complete" || reason === "timeout" ? reason : null;
  renderSimulation();
}

$("#simulation-start").addEventListener("click", () => {
  simulation.started = true;
  simulation.stoppedByUser = false;
  simulation.completionReason = null;
  $("#simulation-status").textContent = "Running model";
  $("#simulation-start").disabled = true;
  $("#simulation-stop").disabled = false;
  createClientSimulation(Number($("#simulation-orders").value));
  $("#simulation-result").textContent = "Accelerated browser model running. This is not an API/DB/Redis/worker load test.";
  simulation.timer = setInterval(stepClientSimulation, 250);
});
$("#simulation-stop").addEventListener("click", () => stopClientSimulation("user"));

checkHealth();

