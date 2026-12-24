const $ = (selector) => document.querySelector(selector);
const state = { actors: null, order: null, rider: null, restaurant: null, customer: null, trackingController: null, pingTimer: null, tripProgress: 0, phase: "idle", lastPing: 0 };

function toast(message, isError = false) {
  const node = $("#toast");
  node.textContent = message;
  node.className = `toast show${isError ? " error" : ""}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove("show"), 3600);
}

function busy(on, title = "Bringing the city online", copy = "Creating riders, a kitchen and a hungry customer.", progress = 12) {
  $("#busy-overlay").classList.toggle("show", on);
  $("#busy-title").textContent = title;
  $("#busy-copy").textContent = copy;
  $("#busy-progress").style.width = `${progress}%`;
  $("#run-demo").disabled = on;
}

async function api(path, { method = "GET", token, body, headers = {} } = {}) {
  const response = await fetch(path, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  let data;
  try { data = await response.json(); } catch { data = {}; }
  if (!response.ok) throw new Error(data?.error?.message ?? `Request failed (${response.status})`);
  return data;
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function resetTracking() {
  if (state.trackingController) state.trackingController.abort();
  if (state.pingTimer) clearInterval(state.pingTimer);
  state.trackingController = null;
  $("#stream-value").innerHTML = `—<small> SSE</small>`;
  state.pingTimer = null;
}

function setJourney(status) {
  const steps = Array.from(document.querySelectorAll(".journey-step"));
  const index = status === "DELIVERED" ? 4 : status === "PICKED_UP" ? 2 : status === "READY" ? 1 : 0;
  steps.forEach((step, i) => {
    step.classList.toggle("done", i < index);
    step.classList.toggle("active", i === index);
    const dot = step.querySelector(".step-dot");
    if (i < index) dot.textContent = "✓";
    else dot.textContent = `0${i + 1}`;
  });
  if (status === "READY") steps[1].querySelector("small").textContent = "Rider reserved · offer accepted";
  if (status === "PICKED_UP") steps[2].querySelector("small").textContent = "Live rider pings every 5 sec";
  if (status === "DELIVERED") steps[3].querySelector("small").textContent = "Handoff confirmed";
}

function renderSnapshot(snapshot) {
  if (!snapshot?.order) return;
  state.phase = snapshot.order.status;
  const id = snapshot.order.id;
  $("#active-count").textContent = ["DELIVERED", "CANCELLED"].includes(snapshot.order.status) ? "0" : "01";
  $("#active-caption").textContent = snapshot.order.status === "DELIVERED" ? "Delivered in this run" : `${snapshot.order.status.replaceAll("_", " ").toLowerCase()} · live order`;
  $("#map-order-id").textContent = `ORD-${id.slice(0, 6).toUpperCase()}`;
  $("#map-order-status").textContent = snapshot.order.status.replaceAll("_", " ");
  $("#map-order-pill").hidden = false;
  $("#order-code").textContent = `ORD-${id.slice(0, 8).toUpperCase()}`;
  $("#order-heading").textContent = snapshot.order.status === "DELIVERED" ? "A clean handoff." : "The handoff, in full.";
  $("#map-empty").classList.add("hidden");
  $("#rider-marker").style.display = snapshot.rider ? "flex" : "none";
  $("#eta-value").textContent = snapshot.eta_minutes === null ? (snapshot.rider ? "Waiting for first fresh ping" : "Searching for a rider") : `${snapshot.eta_minutes} min · urban estimate`;
  if (snapshot.rider?.location) {
    const location = snapshot.rider.location;
    const mapped = state.riderLocation ?? location;
    $("#rider-marker").style.left = `${55 + state.tripProgress * 28}%`;
    $("#rider-marker").style.top = `${48 - state.tripProgress * 22}%`;
    $("#rider-marker .rider-label").innerHTML = `${escapeHtml(snapshot.rider.name.toUpperCase())} <b>${snapshot.order.status === "PICKED_UP" ? "ON ROUTE" : "ONLINE"}</b>`;
  }
  setJourney(snapshot.order.status);
  const button = $("#advance-order");
  button.disabled = !state.rider || ["DELIVERED", "CANCELLED"].includes(snapshot.order.status);
  button.textContent = snapshot.order.status === "PICKED_UP" ? "Confirm delivery ↗" : snapshot.order.status === "DELIVERED" ? "Delivered ✓" : "Confirm pickup ↗";
  if (snapshot.order.status === "PICKED_UP") state.phase = "PICKED_UP";
  $("#queue-count").textContent = ["DELIVERED", "CANCELLED"].includes(snapshot.order.status) ? "0" : "1";
  if (snapshot.rider) {
    $("#queue-body").innerHTML = `<div class="offer-row"><span class="offer-id">ORD-${id.slice(0, 8).toUpperCase()}</span><span class="offer-state">${snapshot.order.status === "DELIVERED" ? "COMPLETE" : snapshot.order.status === "PICKED_UP" ? "ON ROUTE" : "RIDER MATCHED"}</span><span class="offer-meta">${escapeHtml(snapshot.rider.name)} · capacity reserved atomically</span><span class="offer-bonus">${snapshot.eta_minutes === null ? "ETA waiting" : `${snapshot.eta_minutes} min ETA`}</span></div>`;
  }
}

function escapeHtml(value) { return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]); }

function connectTracking() {
  if (!state.order || !state.customer) return;
  if (state.trackingController) state.trackingController.abort();
  const controller = new AbortController();
  state.trackingController = controller;
  (async () => {
    try {
      const response = await fetch(`/api/orders/${state.order.id}/track`, { headers: { Authorization: `Bearer ${state.customer.token}` }, signal: controller.signal });
      if (!response.ok || !response.body) throw new Error(`Tracking stream returned ${response.status}`);
      $("#stream-value").innerHTML = `LIVE<small> SSE</small>`;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!controller.signal.aborted) {
        const next = await reader.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        let separator;
        while ((separator = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          if (!frame.includes("event: tracking")) continue;
          const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
          if (!data) continue;
          renderSnapshot(JSON.parse(data));
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        $("#stream-value").innerHTML = `OFFLINE<small> SSE</small>`;
        toast(error.message || "Tracking stream disconnected.", true);
      }
    }
  })();
}

async function runDemo() {
  resetTracking();
  busy(true, "Bringing the city online", "Creating riders, a kitchen and a hungry customer.", 10);
  try {
    const center = { lat: 12.9716, lng: 77.5946 };
    state.actors = await api("/api/eval/actors", { method: "POST", body: { riders: 7, restaurants: 1, customers: 1, near: center, rider_capacity: 2 } });
    $("#rider-count").innerHTML = `${state.actors.riders.length}<small> online</small>`;
    state.restaurant = state.actors.restaurants[0];
    state.customer = state.actors.customers[0];
    busy(true, "Order is in", "Signing the mock provider event and checking its amount.", 27);
    state.order = await api("/api/orders", {
      method: "POST", token: state.customer.token,
      headers: { "Idempotency-Key": `live-${crypto.randomUUID()}` },
      body: { restaurant_id: state.restaurant.id, items: [{ name: "Basil paneer bowl", quantity: 1, unit_price: 349 }], total: 349, delivery: { lat: center.lat + 0.018, lng: center.lng + 0.014 }, notes: "Leave at the door" }
    });
    await api("/api/eval/payments/succeed", { method: "POST", token: state.customer.token, body: { order_id: state.order.id } });
    busy(true, "Kitchen has it", "Payment verified. Moving through the legal order states.", 46);
    await api(`/api/orders/${state.order.id}/status`, { method: "POST", token: state.restaurant.token, body: { status: "ACCEPTED" } });
    await api(`/api/orders/${state.order.id}/status`, { method: "POST", token: state.restaurant.token, body: { status: "READY" } });
    busy(true, "Finding the closest rider", "The queue worker is checking live location and capacity.", 65);
    let selectedOffer;
    for (let attempt = 0; attempt < 12 && !selectedOffer; attempt++) {
      for (const rider of state.actors.riders) {
        const response = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
        if (response.offers.length) { state.rider = rider; selectedOffer = response.offers[0]; break; }
      }
      if (!selectedOffer) await delay(350);
    }
    if (!selectedOffer) throw new Error("No rider offer appeared. Check the dispatch worker and Redis GEO service.");
    busy(true, "Rider accepted", `Offer had ${Math.round(selectedOffer.distance_m)} metres to pickup.`, 84);
    await api(`/api/riders/${state.rider.id}/offers/accept`, { method: "POST", token: state.rider.token, body: { offer_id: selectedOffer.offer_id } });
    state.riderLocation = { lat: center.lat, lng: center.lng };
    state.tripProgress = 0;
    renderSnapshot({ order: { id: state.order.id, status: "READY", total: state.order.total, currency: "INR", updated_at: new Date().toISOString() }, rider: { id: state.rider.id, name: `Eval Rider ${state.actors.riders.indexOf(state.rider) + 1}`, location: { ...state.riderLocation, updated_at: new Date().toISOString() } }, eta_minutes: 8 });
    connectTracking();
    state.pingTimer = setInterval(async () => {
      if (state.phase !== "PICKED_UP") return;
      state.tripProgress = Math.min(0.82, state.tripProgress + 0.045);
      const target = { lat: center.lat + 0.018, lng: center.lng + 0.014 };
      state.riderLocation = { lat: center.lat + (target.lat - center.lat) * state.tripProgress, lng: center.lng + (target.lng - center.lng) * state.tripProgress };
      try {
        await api(`/api/riders/${state.rider.id}/location`, { method: "POST", token: state.rider.token, body: state.riderLocation });
      } catch (error) { toast(error.message, true); }
      $("#rider-marker").style.left = `${55 + state.tripProgress * 28}%`;
      $("#rider-marker").style.top = `${48 - state.tripProgress * 22}%`;
    }, 5000);
    busy(false);
    toast(`Matched in the background · ${selectedOffer.distance_m} m to pickup`);
  } catch (error) {
    busy(false);
    toast(error.message, true);
  }
}

async function advanceOrder() {
  if (!state.order || !state.rider) return;
  try {
    if (state.phase !== "PICKED_UP") {
      await api(`/api/orders/${state.order.id}/status`, { method: "POST", token: state.rider.token, body: { status: "PICKED_UP" } });
      state.phase = "PICKED_UP";
      toast("Pickup confirmed. Rider location now drives the ETA.");
    } else {
      await api(`/api/orders/${state.order.id}/status`, { method: "POST", token: state.rider.token, body: { status: "DELIVERED" } });
      state.phase = "DELIVERED";
      if (state.pingTimer) clearInterval(state.pingTimer);
      toast("Delivered. Capacity is released for the next order.");
    }
  } catch (error) { toast(error.message, true); }
}

async function askCopilot(question) {
  if (!state.order || !state.customer) return toast("Run the live sandbox to give support a real order.", true);
  $("#copilot-answer").innerHTML = `<span class="answer-line"></span><span>Checking order state and dispatch events…</span>`;
  try {
    const response = await api("/api/support/ask", { method: "POST", token: state.customer.token, body: { question, order_id: state.order.id } });
    $("#copilot-answer").innerHTML = `<span class="answer-line"></span><span>${escapeHtml(response.answer)}</span>`;
    $("#tool-readout").hidden = false;
    $("#tool-readout").textContent = `TOOLS RUN · ${response.tools_called.join(" → ")} · ${response.status}`;
  } catch (error) {
    $("#copilot-answer").innerHTML = `<span class="answer-line"></span><span>${escapeHtml(error.message)}</span>`;
  }
}

$("#run-demo").addEventListener("click", runDemo);
$("#advance-order").addEventListener("click", advanceOrder);
document.querySelectorAll("[data-question]").forEach((button) => button.addEventListener("click", () => askCopilot(button.dataset.question)));
$("#copilot-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("#copilot-input");
  const question = input.value.trim();
  if (!question) return;
  input.value = "";
  askCopilot(question);
});
$("#center-map").addEventListener("click", () => toast("Centered on the active delivery route."));
document.querySelectorAll(".nav-item").forEach((item) => item.addEventListener("click", () => {
  document.querySelectorAll(".nav-item").forEach((link) => link.classList.remove("active"));
  item.classList.add("active");
}));
