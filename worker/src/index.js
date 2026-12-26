const LEGACY_GAS_EMAIL_RELAY =
  "https://script.google.com/macros/s/AKfycbxe1WwM8zoYYR1aU4N2EcsqvAjh0PXgVzPwIh1ZnwaB4YYdfwI-fd8eJysx37lgMplHwQ/exec";

export default {
  // ===========================================================================
  // 15-MINUTE AUTONOMOUS CHRONOS & VISION 2.0 SCHEDULER (CLOUDFLARE CRON)
  // ===========================================================================
  async scheduled(event, env, ctx) {
    ctx.waitUntil(processChronosQueue(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Secret",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const jsonResp = (obj, status = 200) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });

    // -------------------------------------------------------------------------
    // 0. HEALTH & CAPABILITIES CHECK
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/health" || url.pathname === "/api") {
      const ebay = await getEbayStatus(env);
      return jsonResp({
        status: "ok",
        service: "Neon Llama Single-Source Studio & Chronos Engine v2.7",
        geminiConfigured: Boolean(env.GEMINI_API_KEY),
        kvConfigured: Boolean(env.NLG_DB),
        r2Configured: Boolean(env.MEDIA_BUCKET),
        stripeConfigured: Boolean(env.STRIPE_SECRET_KEY),
        makeConfigured: Boolean(env.MAKE_WEBHOOK_URL),
        telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
        ebayClientConfigured: ebay.clientConfigured,
        ebayOAuthReady: ebay.oauthReady,
        ebayConnectedUser: ebay.username || null,
        gasEmailRelay: true,
        vision2Sweep: true,
        timestamp: new Date().toISOString(),
      });
    }

    // -------------------------------------------------------------------------
    // 0A. ADMIN: LINK / AUTO-DISCOVER R2 REELS & INSPECT BATCH (3-REEL WORKFLOW)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/admin/inspect-batch" && request.method === "GET") {
      try {
        const studioToken = env.NLG_STUDIO_ADMIN_TOKEN || "";
        const provided = request.headers.get("x-admin-secret") || url.searchParams.get("key") || "";
        const origin = request.headers.get("origin") || request.headers.get("referer") || "";
        const isAllowedOrigin = !origin || origin.includes("neonllamagarage.com") || origin.includes("localhost");
        if (studioToken && provided !== studioToken) {
          return jsonResp({ success: false, error: "Unauthorized. Invalid studio admin token." }, 401);
        }
        if (!studioToken && !isAllowedOrigin) {
          return jsonResp({ success: false, error: "Forbidden. Cross-origin request denied." }, 403);
        }
        const batchId = String(url.searchParams.get("batchId") || "").trim().toUpperCase();
        if (!batchId) return jsonResp({ success: false, error: "Missing ?batchId=" }, 400);

        const batches = (await env.NLG_DB.get("batches_v1", "json")) || [];
        const batch = batches.find((b) => String(b.id || "").toUpperCase() === batchId) || null;
        const compactId = batchId.replace(/[^A-Z0-9]/g, "");
        const themeToken = String(batch?.theme || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
        const tokens = [batchId, compactId, themeToken, themeToken.replace(/_/g, "-")].filter((t) => t && t.length >= 3);

        const matchingR2Keys = [];
        if (env.MEDIA_BUCKET) {
          const listed = await env.MEDIA_BUCKET.list({ prefix: "" });
          for (const obj of listed?.objects || []) {
            const key = String(obj.key || "");
            const uk = key.toUpperCase();
            if (tokens.some((t) => uk.includes(t))) {
              matchingR2Keys.push({ key, size: obj.size, url: `https://media.neonllamagarage.com/${key}` });
            }
          }
        }
        return jsonResp({ success: true, batchId, tokens, batch, matchingR2Keys });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/admin/link-reels" && request.method === "POST") {
      try {
        const studioToken = env.NLG_STUDIO_ADMIN_TOKEN || "";
        const provided = request.headers.get("x-admin-secret") || url.searchParams.get("key") || "";
        const origin = request.headers.get("origin") || request.headers.get("referer") || "";
        const isAllowedOrigin = !origin || origin.includes("neonllamagarage.com") || origin.includes("localhost");
        if (studioToken && provided !== studioToken) {
          return jsonResp({ success: false, error: "Unauthorized. Invalid studio admin token." }, 401);
        }
        if (!studioToken && !isAllowedOrigin) {
          return jsonResp({ success: false, error: "Forbidden. Cross-origin request denied." }, 403);
        }
        if (!env.NLG_DB) {
          return jsonResp({ success: false, error: "NLG_DB KV binding missing." }, 500);
        }

        const body = await request.json().catch(() => ({}));
        const batchId = String(body.batchId || "").trim().toUpperCase();
        if (!batchId) {
          return jsonResp({ success: false, error: "Missing required batchId." }, 400);
        }

        const batches = (await env.NLG_DB.get("batches_v1", "json")) || [];
        const idx = batches.findIndex((b) => String(b.id || "").toUpperCase() === batchId);
        if (idx === -1) {
          return jsonResp({ success: false, error: `Batch ${batchId} not found in batches_v1.` }, 404);
        }
        const b = batches[idx];

        let teaserVideoUrl = String(body.teaserVideoUrl || "").trim();
        let revealVideoUrl = String(body.revealVideoUrl || "").trim();
        let launchVideoUrl = String(body.launchVideoUrl || "").trim();
        const discoveredKeys = [];

        // Broaden R2 key discovery for batchId / theme (VID_PROCESS ignored)
        if ((!teaserVideoUrl || !revealVideoUrl || !launchVideoUrl) && env.MEDIA_BUCKET) {
          const compactId = batchId.replace(/[^A-Z0-9]/g, "");
          const themeToken = String(b.theme || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
          const tokens = [batchId, compactId, themeToken, themeToken.replace(/_/g, "-")].filter((t) => t && t.length >= 3);

          const listed = await env.MEDIA_BUCKET.list({ prefix: "" });
          const objects = listed?.objects || [];
          for (const obj of objects) {
            const key = String(obj.key || "");
            const uk = key.toUpperCase();
            if (!uk.endsWith(".MP4") || uk.includes("VID_PROCESS")) continue;
            if (!tokens.some((t) => uk.includes(t))) continue;
            discoveredKeys.push(key);
            const pubUrl = `https://media.neonllamagarage.com/${key}`;
            if (!teaserVideoUrl && uk.includes("VID_TEASER")) teaserVideoUrl = pubUrl;
            if (!revealVideoUrl && uk.includes("VID_REVEAL")) revealVideoUrl = pubUrl;
            if (!launchVideoUrl && uk.includes("VID_LAUNCH")) launchVideoUrl = pubUrl;
          }
        }

        const pa = { ...(b.pipelineAssets || {}) };
        if (teaserVideoUrl) {
          b.teaserVideoUrl = teaserVideoUrl;
          pa.VID_TEASER = [teaserVideoUrl];
        }
        if (revealVideoUrl) {
          b.revealVideoUrl = revealVideoUrl;
          pa.VID_REVEAL = [revealVideoUrl];
        }
        if (launchVideoUrl) {
          b.launchVideoUrl = launchVideoUrl;
          pa.VID_LAUNCH = [launchVideoUrl];
        }
        delete pa.VID_PROCESS;
        delete b.processVideoUrl;
        b.pipelineAssets = pa;

        // Optional repair fields for stuck counters
        if (body.unitProgress && typeof body.unitProgress === "object") {
          b.unitProgress = { ...(b.unitProgress || {}), ...body.unitProgress };
        }
        if (body.finishedQty !== undefined && Number.isFinite(Number(body.finishedQty))) {
          b.finishedQty = Number(body.finishedQty);
        }
        if (body.soldQty !== undefined && Number.isFinite(Number(body.soldQty))) {
          b.soldQty = Number(body.soldQty);
        }
        if (body.plannedTotal !== undefined && Number.isFinite(Number(body.plannedTotal))) {
          b.plannedTotal = Number(body.plannedTotal);
        }
        if (body.plannedChase !== undefined && Number.isFinite(Number(body.plannedChase))) {
          b.plannedChase = Number(body.plannedChase);
        }
        if (body.totalStock !== undefined && Number.isFinite(Number(body.totalStock))) {
          b.totalStock = Number(body.totalStock);
        }

        batches[idx] = b;
        await env.NLG_DB.put("batches_v1", JSON.stringify(batches));
        return jsonResp({
          success: true,
          batchId,
          linked: { teaserVideoUrl, revealVideoUrl, launchVideoUrl },
          unitProgress: b.unitProgress || null,
          finishedQty: b.finishedQty ?? null,
          soldQty: b.soldQty ?? null,
          plannedTotal: b.plannedTotal ?? null,
          plannedChase: b.plannedChase ?? null,
          totalStock: b.totalStock ?? null,
          discoveredKeys,
        });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 0B. EBAY OAUTH 2.0 SETUP, ACCOUNT GUARD & CLEANUP
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/ebay/auth-url" && request.method === "GET") {
      try {
        const ebay = await getEbayStatus(env);
        const expectedSecret = env.EBAY_ADMIN_KEY || env.EBAY_CLIENT_SECRET;
        const provided = request.headers.get("x-admin-secret") || url.searchParams.get("key") || "";
        // Allow 1-click setup before first OAuth connection; require secret to overwrite afterward
        if (ebay.oauthReady && (!expectedSecret || provided !== expectedSecret)) {
          return jsonResp({ success: false, error: "eBay OAuth already connected. Pass ?key=<secret> to re-authorize." }, 401);
        }
        const authUrl = buildEbayConsentUrl(env);
        if (url.searchParams.get("redirect") !== "0") {
          return Response.redirect(authUrl, 302);
        }
        return jsonResp({ success: true, authUrl });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/ebay/callback" && request.method === "GET") {
      const code = url.searchParams.get("code");
      if (!code) {
        return jsonResp({ success: false, error: "Missing authorization code from eBay" }, 400);
      }
      try {
        const ebay = await getEbayStatus(env);
        const expectedSecret = env.EBAY_ADMIN_KEY || env.EBAY_CLIENT_SECRET;
        const provided = url.searchParams.get("state_key") || "";
        if (ebay.oauthReady && (!expectedSecret || provided !== expectedSecret)) {
          return jsonResp({ success: false, error: "eBay OAuth is already locked & active." }, 403);
        }
        const authResult = await exchangeEbayAuthCode(env, code);
        if (authResult.blockedWrongAccount) {
          return new Response(
            `<html><body style="background:#0f172a;color:#f8fafc;font-family:sans-serif;padding:40px;text-align:center;max-width:640px;margin:0 auto;">
              <h1 style="color:#f59e0b;">⚠️ Blocked Wrong eBay Account (${authResult.username})</h1>
              <p>Your browser automatically signed in with <strong>${authResult.username}</strong> instead of your Neon Llama Garage eBay account, so we blocked it before saving!</p>
              <p style="background:#1e293b;padding:16px;border-radius:8px;line-height:1.6;">
                Right-click and open <strong><code>https://neonllamagarage.com/api/ebay/auth-url</code></strong> in an <strong>Incognito / Private Window</strong> so eBay asks you to log into <strong>NeonLlamaGarage</strong>.
              </p>
            </body></html>`,
            { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } }
          );
        }

        // Immediately fire Chronos catch-up in background so D-001, D-002 & B-010 list right away!
        ctx.waitUntil(
          (async () => {
            await sendTelegramAlert(
              env,
              `🟢 *EBAY OAUTH CONNECTED (${authResult.username || "NLG"})*\n18-month token saved in SSoT KV — launching +72h catch-up listings now!`
            );
            await processChronosQueue(env, { force: true });
          })()
        );
        return new Response(
          `<html><body style="background:#0f172a;color:#f8fafc;font-family:sans-serif;padding:40px;text-align:center;">
            <h1 style="color:#22d3ee;">✅ Connected eBay Seller: ${authResult.username || "NeonLlamaGarage"}!</h1>
            <p>Your 18-month OAuth Refresh Token is saved in Cloudflare KV (<code>NLG_DB</code>), and Chronos is now pushing <strong>D-001</strong>, <strong>D-002</strong>, and <strong>B-010</strong> to eBay ($59.99 + Free Shipping from 76052).</p>
            <p style="color:#94a3b8;font-size:14px;">Watch Telegram for your 3 live eBay links in ~10 seconds!</p>
          </body></html>`,
          { headers: { "Content-Type": "text/html; charset=utf-8" } }
        );
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/ebay/reset-account" && request.method === "POST") {
      try {
        const expectedSecret = env.EBAY_ADMIN_KEY || env.EBAY_CLIENT_SECRET;
        const provided = request.headers.get("x-admin-secret") || "";
        if (!expectedSecret || provided !== expectedSecret) {
          return jsonResp({ success: false, error: "Unauthorized" }, 401);
        }
        const batches = (await env.NLG_DB.get("batches_v1", "json")) || [];
        const schedule = (await env.NLG_DB.get("schedule_v1", "json")) || [];
        const endedItems = [];

        for (const b of batches) {
          if (b.ebayItemId) {
            try {
              const res = await endEbayListing(env, b.ebayItemId, "NotAvailable");
              endedItems.push({ batchId: b.id, itemId: b.ebayItemId, ...res });
            } catch (err) {
              endedItems.push({ batchId: b.id, itemId: b.ebayItemId, error: err.message });
            }
            delete b.ebayItemId;
            delete b.ebayUrl;
            delete b.ebayStatus;
            delete b.ebayPrice;
            delete b.ebayListedAt;
            delete b.ebayWindowEndsAt;
            delete b.ebayLastAttemptAt;
            delete b.ebayLastError;
          }
        }

        const cleanedSchedule = schedule.filter((ev) => !(ev.phase === "ARCHIVE_SWEEP" && ev.status === "PENDING"));
        await env.NLG_DB.put("batches_v1", JSON.stringify(batches));
        await env.NLG_DB.put("schedule_v1", JSON.stringify(cleanedSchedule));
        await env.NLG_DB.delete("ebay_oauth_v1");
        await env.NLG_DB.delete("ebay_access_token_v1");

        return jsonResp({ success: true, endedItems, resetComplete: true });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/ebay/catchup-live" && request.method === "POST") {
      try {
        const expectedSecret = env.EBAY_ADMIN_KEY || env.EBAY_CLIENT_SECRET;
        const provided = request.headers.get("x-admin-secret") || "";
        if (!expectedSecret || provided !== expectedSecret) {
          return jsonResp({ success: false, error: "Unauthorized" }, 401);
        }
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);

        const body = await request.json().catch(() => ({}));
        const dryRun = body.dryRun !== false; // default safe dryRun=true unless explicitly false
        const targetIds = Array.isArray(body.batchIds) ? body.batchIds : null;

        const batches = (await env.NLG_DB.get("batches_v1", "json")) || [];
        const schedule = (await env.NLG_DB.get("schedule_v1", "json")) || [];
        const now = Date.now();
        const results = [];
        let changed = false;

        for (const b of batches) {
          const stock = parseInt(b.totalStock ?? 0, 10) || 0;
          const isEligible =
            b.section === "active" &&
            stock > 0 &&
            b.ebayStatus !== "ACTIVE" &&
            (!targetIds || targetIds.includes(b.id));
          if (!isEligible) continue;

          try {
            const res = await createOrVerifyEbayListing(env, b, { dryRun });
            results.push({ batchId: b.id, theme: b.theme, model: b.model, stock, ...res });

            if (!dryRun && res.itemId) {
              const sweepIso = new Date(now + 18 * 24 * 3600 * 1000).toISOString();
              b.ebayItemId = res.itemId;
              b.ebayUrl = res.ebayUrl;
              b.ebayStatus = "ACTIVE";
              b.ebayPrice = res.price;
              b.ebayListedAt = new Date(now).toISOString();
              b.ebayWindowEndsAt = sweepIso;
              changed = true;

              // Queue +18d ARCHIVE_SWEEP if none pending for this batch
              const hasSweep = schedule.some(
                (ev) => ev.batchId === b.id && ev.phase === "ARCHIVE_SWEEP" && ev.status === "PENDING"
              );
              if (!hasSweep) {
                schedule.push({
                  id: `EVT-${b.id}-ARCHIVE-${now}`,
                  batchId: b.id,
                  theme: b.theme,
                  model: b.model,
                  phase: "ARCHIVE_SWEEP",
                  scheduledAt: sweepIso,
                  status: "PENDING",
                });
              }
            }
          } catch (itemErr) {
            results.push({ batchId: b.id, theme: b.theme, model: b.model, error: itemErr.message });
          }
        }

        if (changed) {
          schedule.sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());
          await env.NLG_DB.put("batches_v1", JSON.stringify(batches));
          await env.NLG_DB.put("schedule_v1", JSON.stringify(schedule));

          const listedLines = results
            .filter((r) => r.ebayUrl)
            .map((r) => `• *${r.batchId}* (${r.theme} ${r.model}): ${r.ebayUrl}`)
            .join("\n");
          if (listedLines) {
            ctx.waitUntil(
              sendTelegramAlert(
                env,
                `🏷️ *EBAY SCARCITY-DRIP LIVE (1 QTY @ $59.99 FREE SHIP)*\n${listedLines}\n• Auto-replenishes 1-by-1 until +18d window or Sold Out!`
              )
            );
          }
        }

        return jsonResp({ success: true, dryRun, count: results.length, results });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 0D. CARD STUDIO & DONOR CAR LISTING ENGINE (/api/card-studio/*)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/card-studio/state" && request.method === "GET") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const [designs, runs, queue, settings] = await Promise.all([
          env.NLG_DB.get("card_designs_v1", "json"),
          env.NLG_DB.get("donor_car_runs_v1", "json"),
          env.NLG_DB.get("nlg_fulfillment_queue_v1", "json"),
          env.NLG_DB.get("nlg_ebay_settings_v1", "json"),
        ]);
        return jsonResp({
          success: true,
          designs: Array.isArray(designs) ? designs : [],
          runs: Array.isArray(runs) ? runs : [],
          queue: Array.isArray(queue) ? queue : [],
          settings: settings || {},
        });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/card-studio/public" && request.method === "GET") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const [designs, runs, settings] = await Promise.all([
          env.NLG_DB.get("card_designs_v1", "json"),
          env.NLG_DB.get("donor_car_runs_v1", "json"),
          env.NLG_DB.get("nlg_ebay_settings_v1", "json"),
        ]);
        const activeDesigns = (Array.isArray(designs) ? designs : []).filter(
          (d) => String(d.status || "DRAFT").toUpperCase() === "ACTIVE" || Boolean(d.card_only_ebay_item_id)
        );
        const allRuns = Array.isArray(runs) ? runs : [];
        const enriched = activeDesigns.map((d) => {
          const matchingRuns = allRuns.filter((r) => r.design_id === d.design_id);
          const activeRun = matchingRuns.find((r) => (parseInt(r.qty_on_hand ?? 0, 10) || 0) > 0 && r.with_car_ebay_item_id) || matchingRuns[0] || null;
          const qtyOnHand = matchingRuns.reduce((sum, r) => sum + Math.max(0, parseInt(r.qty_on_hand ?? 0, 10) || 0), 0);
          return {
            ...d,
            qty_on_hand: qtyOnHand,
            active_run: activeRun,
          };
        });
        return jsonResp({
          success: true,
          designs: enriched,
          storeLimitedCustomsUrl: settings?.storeLimitedCustomsUrl || "",
        });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/card-studio/save" && request.method === "POST") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const body = await request.json();
        const writes = [];
        if (Array.isArray(body.designs)) writes.push(env.NLG_DB.put("card_designs_v1", JSON.stringify(body.designs)));
        if (Array.isArray(body.runs)) writes.push(env.NLG_DB.put("donor_car_runs_v1", JSON.stringify(body.runs)));
        if (Array.isArray(body.queue)) writes.push(env.NLG_DB.put("nlg_fulfillment_queue_v1", JSON.stringify(body.queue)));
        if (body.settings && typeof body.settings === "object") writes.push(env.NLG_DB.put("nlg_ebay_settings_v1", JSON.stringify(body.settings)));
        await Promise.all(writes);
        if (body.settings?.googleSheetWebhookUrl) {
          ctx.waitUntil(syncCardStudioToGoogleSheets(body.settings.googleSheetWebhookUrl, body).catch(() => {}));
        }
        return jsonResp({ success: true });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/card-studio/publish-card" && request.method === "POST") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const body = await request.json();
        const dryRun = Boolean(body.dryRun);
        const designId = String(body.design_id || "").trim();
        const designs = (await env.NLG_DB.get("card_designs_v1", "json")) || [];
        const settings = (await env.NLG_DB.get("nlg_ebay_settings_v1", "json")) || {};
        const design = body.design || designs.find((d) => d.design_id === designId);
        if (!design) return jsonResp({ success: false, error: "Design not found" }, 404);

        const res = await createOrVerifyCardOnlyListing(env, design, settings, { dryRun });
        if (!dryRun && res.itemId) {
          const idx = designs.findIndex((d) => d.design_id === design.design_id);
          const updated = { ...design, status: "ACTIVE", card_only_ebay_item_id: res.itemId, card_only_ebay_url: res.ebayUrl };
          if (idx >= 0) designs[idx] = updated;
          else designs.unshift(updated);
          await env.NLG_DB.put("card_designs_v1", JSON.stringify(designs));
        }
        return jsonResp({ success: true, ...res });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/card-studio/publish-car" && request.method === "POST") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const body = await request.json();
        const dryRun = Boolean(body.dryRun);
        const runId = String(body.run_id || "").trim();
        const [designs, runs, settings] = await Promise.all([
          env.NLG_DB.get("card_designs_v1", "json"),
          env.NLG_DB.get("donor_car_runs_v1", "json"),
          env.NLG_DB.get("nlg_ebay_settings_v1", "json"),
        ]);
        const runList = Array.isArray(runs) ? runs : [];
        const designList = Array.isArray(designs) ? designs : [];
        const run = body.run || runList.find((r) => r.run_id === runId);
        if (!run) return jsonResp({ success: false, error: "Donor car run not found" }, 404);
        const design = body.design || designList.find((d) => d.design_id === run.design_id);
        if (!design) return jsonResp({ success: false, error: `Parent design ${run.design_id} not found` }, 404);

        const res = await createOrVerifyDonorCarListing(env, design, run, settings || {}, { dryRun });
        if (!dryRun && res.itemId) {
          const idx = runList.findIndex((r) => r.run_id === run.run_id);
          const updated = {
            ...run,
            calculated_std_price: res.standardPrice,
            calculated_prm_price: res.premiumPrice,
            with_car_ebay_item_id: res.itemId,
            with_car_ebay_url: res.ebayUrl,
            listing_state: "ACTIVE",
          };
          if (idx >= 0) runList[idx] = updated;
          else runList.unshift(updated);
          await env.NLG_DB.put("donor_car_runs_v1", JSON.stringify(runList));
        }
        return jsonResp({ success: true, ...res });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/card-studio/end-car" && request.method === "POST") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const body = await request.json();
        const runId = String(body.run_id || "").trim();
        const runs = (await env.NLG_DB.get("donor_car_runs_v1", "json")) || [];
        const idx = runs.findIndex((r) => r.run_id === runId);
        if (idx < 0) return jsonResp({ success: false, error: "Run not found" }, 404);
        const run = runs[idx];
        const endRes = run.with_car_ebay_item_id
          ? await endEbayListing(env, run.with_car_ebay_item_id, "NotAvailable")
          : { skipped: true };
        runs[idx] = { ...run, listing_state: "ENDED_SOLD_OUT", qty_on_hand: 0 };
        await env.NLG_DB.put("donor_car_runs_v1", JSON.stringify(runs));
        return jsonResp({ success: true, ...endRes });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 0E. GOOGLE SHEETS & DRIVE SSoT BRIDGE (/api/ssot/*)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/ssot/config") {
      if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
      if (request.method === "GET") {
        const saved = await env.NLG_DB.get("nlg_gas_ssot_url_v1");
        return jsonResp({ success: true, gasSsotUrl: saved || env.GAS_SSOT_URL || "" });
      }
      if (request.method === "POST") {
        const body = await request.json();
        const gasUrl = String(body.gasSsotUrl || "").trim();
        await env.NLG_DB.put("nlg_gas_ssot_url_v1", gasUrl);
        return jsonResp({ success: true, gasSsotUrl: gasUrl });
      }
    }

    if (url.pathname === "/api/ssot/proxy") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const gasUrl = (await env.NLG_DB.get("nlg_gas_ssot_url_v1")) || env.GAS_SSOT_URL || "";
        if (!gasUrl) return jsonResp({ success: false, configured: false, error: "Google Sheet SSoT Web App URL not configured yet." }, 400);
        if (request.method === "GET") {
          const qs = url.search || "";
          const resp = await fetch(gasUrl + qs, { redirect: "follow" });
          const text = await resp.text();
          return new Response(text, { status: resp.status, headers: { "Content-Type": "application/json", ...corsHeaders } });
        }
        if (request.method === "POST") {
          const payload = await request.text();
          const resp = await fetch(gasUrl, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: payload,
            redirect: "follow",
          });
          const text = await resp.text();
          return new Response(text, { status: resp.status, headers: { "Content-Type": "application/json", ...corsHeaders } });
        }
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 1. PUBLIC STOREFRONT & STUDIO SSoT FEED (GET /api/storefront-feed)
    //    Also opportunistically ticks Chronos in background as a backup pulse!
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/storefront-feed" && request.method === "GET") {
      try {
        if (!env.NLG_DB) {
          return jsonResp({ success: false, error: "NLG_DB KV namespace not bound yet" }, 503);
        }
        ctx.waitUntil(processChronosQueue(env));

        const raw = await env.NLG_DB.get("batches_v1", "json");
        const allBatches = Array.isArray(raw) ? raw : [];
        const includeAll = url.searchParams.get("scope") === "studio";
        const filtered = includeAll
          ? allBatches
          : allBatches.filter(
              (b) => b.section === "active" || b.section === "vault" || b.status === "Ready" || b.status === "Sold"
            );

        return jsonResp({ success: true, batches: filtered, updatedAt: new Date().toISOString() });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 2. SAVE / SYNC STUDIO FLEET STATE TO SSoT KV (POST /api/sync-batches)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/sync-batches" && request.method === "POST") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const body = await request.json();
        if (!Array.isArray(body.batches)) return jsonResp({ success: false, error: "batches array required" }, 400);
        await env.NLG_DB.put("batches_v1", JSON.stringify(body.batches));
        if (env.STRIPE_SECRET_KEY) {
          ctx.waitUntil(syncAllActiveStripeCaps(env.STRIPE_SECRET_KEY, body.batches));
        }
        return jsonResp({ success: true, count: body.batches.length });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 3. UPLOAD FINAL STOREFRONT / REEL MEDIA ONLY TO R2 (/api/upload-r2)
    //    Supports raw binary stream (?key=foo.mp4) OR JSON { key, base64/sourceUrl }
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/upload-r2" && (request.method === "POST" || request.method === "PUT")) {
      try {
        if (!env.MEDIA_BUCKET) return jsonResp({ success: false, error: "MEDIA_BUCKET R2 not bound" }, 503);
        const queryKey = url.searchParams.get("key");
        if (queryKey) {
          const safeKey = String(queryKey).replace(/[^a-zA-Z0-9._-]/g, "_");
          const ct = request.headers.get("content-type") || (safeKey.endsWith(".mp4") ? "video/mp4" : "image/jpeg");
          await env.MEDIA_BUCKET.put(safeKey, request.body, { httpMetadata: { contentType: ct } });
          return jsonResp({ success: true, key: safeKey, url: `https://media.neonllamagarage.com/${safeKey}` });
        }

        const body = await request.json();
        const key = String(body.key || "").replace(/[^a-zA-Z0-9._-]/g, "_");
        if (!key) return jsonResp({ success: false, error: "Missing key" }, 400);

        let bytes;
        let contentType = body.mimeType || "image/jpeg";

        if (body.base64) {
          const rawB64 = body.base64.includes(",") ? body.base64.split(",")[1] : body.base64;
          bytes = Uint8Array.from(atob(rawB64), (c) => c.charCodeAt(0));
        } else if (body.sourceUrl) {
          const srcResp = await fetch(body.sourceUrl);
          if (!srcResp.ok) throw new Error(`Failed to fetch sourceUrl (${srcResp.status})`);
          contentType = srcResp.headers.get("content-type") || contentType;
          bytes = await srcResp.arrayBuffer();
        } else {
          return jsonResp({ success: false, error: "Provide base64 or sourceUrl" }, 400);
        }

        await env.MEDIA_BUCKET.put(key, bytes, { httpMetadata: { contentType } });
        return jsonResp({ success: true, key, url: `https://media.neonllamagarage.com/${key}` });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 3A. MEDIA PROXY (CORS-SAFE CANVAS CROPPING) & MEDIA DELETE
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/media/proxy" && request.method === "GET") {
      try {
        const targetUrl = url.searchParams.get("url");
        if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
          return new Response("Invalid url", { status: 400, headers: corsHeaders });
        }
        const upstream = await fetch(targetUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; NeonLlamaGarage/1.0)" }
        });
        if (!upstream.ok) return new Response("Upstream error", { status: upstream.status, headers: corsHeaders });
        const headers = new Headers(upstream.headers);
        headers.set("Access-Control-Allow-Origin", "*");
        headers.set("Cache-Control", "public, max-age=3600");
        return new Response(upstream.body, { status: 200, headers });
      } catch (err) {
        return new Response(err.message, { status: 500, headers: corsHeaders });
      }
    }

    if (url.pathname === "/api/media/delete" && request.method === "POST") {
      try {
        const body = await request.json();
        const { fileId, r2Key } = body || {};
        if (r2Key && env.MEDIA_BUCKET) {
          await env.MEDIA_BUCKET.delete(r2Key).catch(() => {});
        }
        if (fileId && env.GOOGLE_DRIVE_ACCESS_TOKEN) {
          await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`, {
            method: "PATCH",
            headers: {
              Authorization: `Bearer ${env.GOOGLE_DRIVE_ACCESS_TOKEN}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ trashed: true }),
          }).catch(() => {});
        }
        return jsonResp({ success: true });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/media/upload" && request.method === "POST") {
      try {
        let dropId = "unknown";
        let slotKey = "cropped";
        let oldUrl = "";
        let bytes = null;
        let contentType = "image/jpeg";

        const ct = request.headers.get("content-type") || "";
        if (ct.includes("multipart/form-data")) {
          const form = await request.formData();
          const file = form.get("file");
          dropId = String(form.get("dropId") || "unknown");
          slotKey = String(form.get("slotKey") || "cropped");
          oldUrl = String(form.get("oldUrl") || "").trim();
          if (file && typeof file.arrayBuffer === "function") {
            bytes = new Uint8Array(await file.arrayBuffer());
            contentType = file.type || "image/jpeg";
          }
        } else {
          const body = await request.json();
          dropId = String(body.dropId || body.batchId || "unknown");
          slotKey = String(body.slotKey || body.slotTag || "cropped");
          oldUrl = String(body.oldUrl || "").trim();
          const dataUrl = String(body.dataUrl || "");
          const b64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;
          if (b64) {
            const bin = atob(b64);
            bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          }
        }

        if (!bytes || bytes.length === 0) {
          return jsonResp({ ok: false, success: false, error: "No image data provided" }, 400);
        }

        const safeDrop = dropId.replace(/[^a-zA-Z0-9_-]/g, "_");
        const safeSlot = slotKey.replace(/[^a-zA-Z0-9_-]/g, "_");
        const r2Key = `drops/${safeDrop}/[${safeSlot}]_${safeDrop}.jpg`;
        if (env.MEDIA_BUCKET) {
          await env.MEDIA_BUCKET.put(r2Key, bytes, { httpMetadata: { contentType } });
          if (oldUrl) {
            const m = oldUrl.match(/media\.neonllamagarage\.com\/([^?]+)/i);
            const oldKey = m ? decodeURIComponent(m[1]) : null;
            if (oldKey && oldKey !== r2Key) {
              await env.MEDIA_BUCKET.delete(oldKey).catch(() => {});
            }
          }
        }
        const publicUrl = `https://media.neonllamagarage.com/${r2Key}?v=${Date.now()}`;
        return jsonResp({ ok: true, success: true, url: publicUrl, r2Key });
      } catch (err) {
        return jsonResp({ ok: false, success: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/media/reassign" && request.method === "POST") {
      try {
        const body = await request.json();
        const dropId = String(body.dropId || "").trim();
        const oldSlot = String(body.oldSlot || "").trim();
        const newSlot = String(body.newSlot || "").trim();
        const sourceUrl = String(body.sourceUrl || "").trim();
        const replacedTargetUrl = String(body.replacedTargetUrl || "").trim();

        if (!dropId || !newSlot || !sourceUrl) {
          return jsonResp({ ok: false, success: false, error: "Missing dropId, newSlot, or sourceUrl" }, 400);
        }

        const safeDrop = dropId.replace(/[^a-zA-Z0-9_-]/g, "_");
        const safeNewSlot = newSlot.replace(/[^a-zA-Z0-9_-]/g, "_");
        const newKey = `drops/${safeDrop}/[${safeNewSlot}]_${safeDrop}.jpg`;

        // Fetch bytes from sourceUrl (handles R2 or Drive lh3 at full res =s0)
        const fetchUrl = sourceUrl.replace(/(lh3\.googleusercontent\.com\/d\/[a-zA-Z0-9_-]+)=[ws]\d+/i, "$1=s0");
        const resp = await fetch(fetchUrl, { headers: { "User-Agent": "Mozilla/5.0 (compatible; NeonLlamaGarage/1.0)" } });
        if (!resp.ok) throw new Error(`Failed to fetch source image (${resp.status})`);
        const bytes = new Uint8Array(await resp.arrayBuffer());
        const contentType = resp.headers.get("content-type") || "image/jpeg";

        if (env.MEDIA_BUCKET) {
          await env.MEDIA_BUCKET.put(newKey, bytes, { httpMetadata: { contentType } });

          // Delete old R2 object if sourceUrl was an R2 file with a different key
          const extractR2Key = (u) => {
            const m = String(u || "").match(/media\.neonllamagarage\.com\/([^?]+)/i);
            return m ? decodeURIComponent(m[1]) : null;
          };
          const oldKey = extractR2Key(sourceUrl);
          if (oldKey && oldKey !== newKey) {
            await env.MEDIA_BUCKET.delete(oldKey).catch(() => {});
          }
          const replacedKey = extractR2Key(replacedTargetUrl);
          if (replacedKey && replacedKey !== newKey) {
            await env.MEDIA_BUCKET.delete(replacedKey).catch(() => {});
          }
        }

        const newUrl = `https://media.neonllamagarage.com/${newKey}?v=${Date.now()}`;
        return jsonResp({ ok: true, success: true, url: newUrl, r2Key: newKey, oldSlot, newSlot });
      } catch (err) {
        return jsonResp({ ok: false, success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 3A-2. 1-CLICK SYNC PHOTOS (AND OPTIONAL HTML) TO LIVE EBAY LISTING
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/ebay/sync-photos" && request.method === "POST") {
      try {
        if (!env.NLG_DB) return jsonResp({ ok: false, success: false, error: "NLG_DB KV not bound" }, 503);
        const body = await request.json();
        const dropId = String(body.dropId || "").trim();
        const target = body.target === "car" ? "car" : "card";
        const rawUrls = Array.isArray(body.imageUrls) ? body.imageUrls : [];
        const descriptionHtml = typeof body.descriptionHtml === "string" && body.descriptionHtml.trim() ? body.descriptionHtml.trim() : null;
        const titleVal = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : null;

        if (!dropId) return jsonResp({ ok: false, success: false, error: "Missing dropId" }, 400);
        if (rawUrls.length === 0) return jsonResp({ ok: false, success: false, error: "Select at least 1 photo to sync." }, 400);

        const batches = (await env.NLG_DB.get("batches_v1", "json")) || [];
        const batch = batches.find((x) => x.id === dropId);
        const itemId = String(
          body.itemId ||
          (target === "car" ? batch?.ebayItemId : batch?.cardOnlyEbayItemId) ||
          ""
        ).trim();

        if (!itemId) {
          return jsonResp({ ok: false, success: false, error: `No live eBay Item ID found for ${dropId} (${target}). Publish it first.` }, 404);
        }

        // Mirror any Google Drive / external HTTPS URLs into R2 at full resolution (=s0)
        const safeDrop = dropId.replace(/[^a-zA-Z0-9_-]/g, "_");
        const finalUrls = [];
        for (let i = 0; i < rawUrls.length; i++) {
          const u = rawUrls[i];
          if (!u || typeof u !== "string" || !u.startsWith("https://")) continue;
          if (u.includes("media.neonllamagarage.com/")) {
            if (!finalUrls.includes(u)) finalUrls.push(u);
            continue;
          }
          if (env.MEDIA_BUCKET) {
            try {
              const fetchUrl = u.replace(/(lh3\.googleusercontent\.com\/d\/[a-zA-Z0-9_-]+)=[ws]\d+/i, "$1=s0");
              const resp = await fetch(fetchUrl, { headers: { "User-Agent": "Mozilla/5.0 (compatible; NeonLlamaGarage/1.0)" } });
              if (resp.ok) {
                const buf = new Uint8Array(await resp.arrayBuffer());
                const r2Key = `drops/${safeDrop}/ebay_sync_${target}_${i}_${Date.now()}.jpg`;
                await env.MEDIA_BUCKET.put(r2Key, buf, { httpMetadata: { contentType: "image/jpeg" } });
                const pub = `https://media.neonllamagarage.com/${r2Key}`;
                if (!finalUrls.includes(pub)) finalUrls.push(pub);
                continue;
              }
            } catch (_) {}
          }
          if (!finalUrls.includes(u)) finalUrls.push(u);
        }

        const r2Gallery = finalUrls.slice(0, 12);
        if (r2Gallery.length === 0) {
          return jsonResp({ ok: false, success: false, error: "No valid HTTPS image URLs available to push." }, 400);
        }
        const gallery = await ensureEbayEpsUrls(env, r2Gallery);

        const titleXml = titleVal ? `<Title>${xmlEscape(titleVal)}</Title>` : "";
        const descXml = descriptionHtml ? `<Description><![CDATA[${descriptionHtml}]]></Description>` : "";
        const reviseXml = `<Item>
        <ItemID>${xmlEscape(itemId)}</ItemID>
        ${titleXml}
        ${descXml}
        <PictureDetails>${gallery.map((u) => `<PictureURL>${xmlEscape(u)}</PictureURL>`).join("")}</PictureDetails>
      </Item>`;

        const resObj = await callEbayTradingApi(env, "ReviseFixedPriceItem", reviseXml);

        if (batch) {
          if (target === "car") batch.hero = r2Gallery[0];
          const prevImages = Array.isArray(batch.images) ? batch.images : [];
          batch.images = [...new Set([...r2Gallery, ...prevImages])];
          batch.epsImages = gallery;
          await env.NLG_DB.put("batches_v1", JSON.stringify(batches));
        }

        return jsonResp({
          ok: true,
          success: true,
          itemId,
          ebayUrl: `https://www.ebay.com/itm/${itemId}`,
          photoCount: gallery.length,
          updatedHtml: Boolean(descriptionHtml),
          updatedTitle: Boolean(titleVal),
          warnings: resObj.warnings || [],
        });
      } catch (err) {
        return jsonResp({ ok: false, success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 3A-2. ONE-TIME EPS IMAGE REPAIR PASS FOR EXISTING ACTIVE LISTINGS
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/ebay/repair-eps-images" && request.method === "POST") {
      try {
        if (!env.NLG_DB) return jsonResp({ ok: false, success: false, error: "NLG_DB KV not bound" }, 503);
        let body = {};
        try { body = await request.json(); } catch (_) {}
        const dryRun = Boolean(body.dryRun);
        const targetItemId = body.itemId ? String(body.itemId).trim() : null;
        const limit = body.limit ? Math.max(1, parseInt(body.limit, 10) || 1) : null;

        const itemIds = new Set();
        if (targetItemId) {
          itemIds.add(targetItemId);
        } else {
          // 1. Fetch active listings directly from eBay GetMyeBaySelling
          try {
            const sellingRes = await callEbayTradingApi(
              env,
              "GetMyeBaySelling",
              `<ActiveList><Include>true</Include><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>1</PageNumber></Pagination></ActiveList>`
            );
            const activeBlock = extractXmlTag(sellingRes.xml, "ActiveList");
            const itemBlocks = extractAllXmlBlocks(activeBlock, "Item");
            for (const blk of itemBlocks) {
              const id = extractXmlTag(blk, "ItemID");
              if (id) itemIds.add(id.trim());
            }
          } catch (_) {}

          // 2. Also include any active ItemIDs tracked in KV
          const batches = (await env.NLG_DB.get("batches_v1", "json")) || [];
          for (const b of batches) {
            if (b?.ebayItemId) itemIds.add(String(b.ebayItemId).trim());
            if (b?.cardOnlyEbayItemId) itemIds.add(String(b.cardOnlyEbayItemId).trim());
          }
          const designs = (await env.NLG_DB.get("nlg_card_designs_v1", "json")) || [];
          for (const d of designs) {
            if (d?.card_only_ebay_item_id) itemIds.add(String(d.card_only_ebay_item_id).trim());
          }
          const runs = (await env.NLG_DB.get("nlg_donor_runs_v1", "json")) || [];
          for (const r of runs) {
            if (r?.with_car_ebay_item_id) itemIds.add(String(r.with_car_ebay_item_id).trim());
          }
        }

        const allIds = [...itemIds].filter(Boolean);
        const idsToProcess = limit ? allIds.slice(0, limit) : allIds;

        const repaired = [];
        const skipped = [];
        const errors = [];

        for (const itemId of idsToProcess) {
          try {
            const getItemRes = await callEbayTradingApi(
              env,
              "GetItem",
              `<ItemID>${xmlEscape(itemId)}</ItemID><DetailLevel>ReturnAll</DetailLevel>`
            );
            const listingStatus = extractXmlTag(getItemRes.xml, "ListingStatus");
            if (listingStatus && listingStatus !== "Active") {
              skipped.push({ itemId, reason: `ListingStatus=${listingStatus}` });
              continue;
            }
            const picDetails = extractXmlTag(getItemRes.xml, "PictureDetails");
            const liveUrls = extractAllXmlBlocks(picDetails, "PictureURL").map((u) => u.trim()).filter(Boolean);

            if (liveUrls.length === 0) {
              skipped.push({ itemId, reason: "No PictureURLs found on eBay" });
              continue;
            }
            if (liveUrls.every((u) => isEpsUrl(u))) {
              skipped.push({ itemId, reason: "Already using i.ebayimg.com EPS URLs", count: liveUrls.length });
              continue;
            }

            const epsUrls = await ensureEbayEpsUrls(env, liveUrls);
            if (!dryRun) {
              const reviseXml = `<Item>
                <ItemID>${xmlEscape(itemId)}</ItemID>
                <PictureDetails>${epsUrls.map((u) => `<PictureURL>${xmlEscape(u)}</PictureURL>`).join("")}</PictureDetails>
              </Item>`;
              await callEbayTradingApi(env, "ReviseFixedPriceItem", reviseXml);
            }
            repaired.push({ itemId, dryRun, before: liveUrls, after: epsUrls });
          } catch (err) {
            errors.push({ itemId, error: err.message });
          }
        }

        return jsonResp({
          ok: true,
          success: true,
          dryRun,
          totalDiscovered: allIds.length,
          totalChecked: idsToProcess.length,
          repairedCount: repaired.length,
          skippedCount: skipped.length,
          errorCount: errors.length,
          repaired,
          skipped,
          errors,
        });
      } catch (err) {
        return jsonResp({ ok: false, success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 3B. PACKAGE-ONLY TWO-LISTING EBAY + STOREFRONT PUBLISHER
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/deploy/publish-package-drop" && request.method === "POST") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const body = await request.json();
        const dropId = body.dropId || body.id;
        if (!dropId) return jsonResp({ success: false, error: "Missing dropId" }, 400);

        const target = body.target || "both"; // 'card' | 'car' | 'both'
        const dryRun = Boolean(body.dryRun);
        const batches = (await env.NLG_DB.get("batches_v1", "json")) || [];
        let batch = batches.find((x) => x.id === dropId);
        if (!batch) {
          batch = { id: dropId, buildMode: "package", unitProgress: {} };
          batches.push(batch);
        } else if (!batch.buildMode) {
          batch.buildMode = "package";
        }
        batch.unitProgress = batch.unitProgress || {};
        const packagedQty = Math.max(0, parseInt(body.packagedQty ?? batch.unitProgress.fleetPackaged ?? 0, 10) || 0);
        const cardPrice = Number(body.cardPrice || batch.cardOnlyPrice || 14.99).toFixed(2);
        const carPrice = Number(body.carPrice || batch.ebayPrice || batch.price || 59.99).toFixed(2);
        const baseDesc = body.descriptionHtml || batch.storyHtml || `<p>Neon Llama Garage Custom Collector Release — ${xmlEscape(batch.theme || "")} ${xmlEscape(batch.model || "")}</p>`;

        const ensureR2Urls = async (rawUrls) => {
          const finalUrls = [];
          const safeDrop = String(dropId).replace(/[^a-zA-Z0-9_-]/g, "_");
          for (let i = 0; i < rawUrls.length; i++) {
            const u = rawUrls[i];
            if (!u || typeof u !== "string" || !u.startsWith("https://")) continue;
            if (u.includes("media.neonllamagarage.com/") || isEpsUrl(u)) {
              if (!finalUrls.includes(u)) finalUrls.push(u);
              continue;
            }
            // Mirror Drive lh3 or external HTTPS URL into MEDIA_BUCKET R2 at full original resolution
            if (env.MEDIA_BUCKET) {
              try {
                const fetchUrl = u.replace(/(lh3\.googleusercontent\.com\/d\/[a-zA-Z0-9_-]+)=[ws]\d+/i, "$1=s0");
                const resp = await fetch(fetchUrl, { headers: { "User-Agent": "Mozilla/5.0 (compatible; NeonLlamaGarage/1.0)" } });
                if (resp.ok) {
                  const buf = new Uint8Array(await resp.arrayBuffer());
                  const r2Key = `drops/${safeDrop}/ebay_${target}_${i}_${Date.now()}.jpg`;
                  await env.MEDIA_BUCKET.put(r2Key, buf, { httpMetadata: { contentType: "image/jpeg" } });
                  const pub = `https://media.neonllamagarage.com/${r2Key}`;
                  if (!finalUrls.includes(pub)) finalUrls.push(pub);
                  continue;
                }
              } catch (_) {}
            }
            if (!finalUrls.includes(u)) finalUrls.push(u);
          }
          return finalUrls.slice(0, 12);
        };

        const findUrlsForTag = (tag) => {
          const found = [];
          const tu = String(tag || "").toUpperCase();
          const pa = batch.pipelineAssets || {};
          const v = pa[tag];
          if (Array.isArray(v)) v.forEach((u) => typeof u === "string" && u.startsWith("https://") && !found.includes(u) && found.push(u));
          else if (typeof v === "string" && v.startsWith("https://") && !found.includes(v)) found.push(v);

          if (Array.isArray(batch.images)) {
            for (const u of batch.images) {
              if (typeof u === "string" && u.startsWith("https://") && u.toUpperCase().includes(tu) && !found.includes(u)) {
                found.push(u);
              }
            }
          }
          if (Array.isArray(batch.driveFiles)) {
            for (const df of batch.driveFiles) {
              if (!df) continue;
              const dfTag = String(df.tag || "").toUpperCase();
              const dfName = String(df.name || df.filename || "").toUpperCase();
              if (dfTag === tu || dfName.includes(`[${tu}]`) || dfName.includes(tu)) {
                const u = df.thumb || (df.id ? `https://lh3.googleusercontent.com/d/${df.id}=w2000` : df.url);
                if (typeof u === "string" && u.startsWith("https://") && !found.includes(u)) found.push(u);
              }
            }
          }
          return found;
        };

        const collectR2 = (tags, { cardBackFallback = false } = {}) => {
          const rearFallbackTags = ["PKG_PRINT_R", "IMG_PKG_R", "PKG_MASTER_R"];
          if (Array.isArray(body.imageUrls) && body.imageUrls.length > 0) {
            const explicit = body.imageUrls.filter((u) => typeof u === "string" && u.startsWith("https://"));
            if (!cardBackFallback || explicit.length >= 2) {
              return explicit.slice(0, 12);
            }
            // Only 1 explicit image provided for Card-Only: try to append card back fallback
            const out = [...explicit];
            for (const fbTag of ["IMG_CARD_R", ...rearFallbackTags]) {
              const fbUrl = findUrlsForTag(fbTag).find((u) => !out.includes(u));
              if (fbUrl) {
                out.push(fbUrl);
                break;
              }
            }
            return out.slice(0, 12);
          }

          const out = [];
          let hasCardFront = false;
          let hasCardRear = false;
          for (const t of tags) {
            const matched = findUrlsForTag(t);
            for (const u of matched) {
              if (!out.includes(u)) {
                out.push(u);
                if (t === "IMG_CARD_F") hasCardFront = true;
                if (t === "IMG_CARD_R") hasCardRear = true;
              }
            }
            if (cardBackFallback && t === "IMG_CARD_R" && !hasCardRear) {
              for (const fbTag of rearFallbackTags) {
                const fbUrl = findUrlsForTag(fbTag).find((u) => !out.includes(u));
                if (fbUrl) {
                  if (hasCardFront && out.length >= 1) {
                    out.splice(1, 0, fbUrl);
                  } else {
                    out.push(fbUrl);
                  }
                  hasCardRear = true;
                  break;
                }
              }
            }
          }
          return out.slice(0, 12);
        };

        const xmlUnescape = (s) => String(s || "")
          .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, "&");

        const postalCode = String(env.EBAY_POSTAL_CODE || "76052").trim();
        const locationText = String(env.EBAY_LOCATION || "Haslet, TX").trim();
        const dispatchDays = parseInt(env.EBAY_DISPATCH_DAYS || "2", 10) || 2;
        const results = { ok: true, success: true, dryRun, target, itemId: null, ebayUrl: null, fees: null, warnings: [], cardItemId: batch.cardOnlyEbayItemId || null, carItemId: batch.ebayItemId || null, cardsListed: batch.unitProgress.cardsListed || 0, packagedListed: batch.unitProgress.packagedListed || 0 };

        // 1. Card-Only Listing (CategoryID 183050, Quantity 3)
        if (target === "card" || target === "both") {
          const existingCardItemId = String(body.existingCardItemId || batch.cardOnlyEbayItemId || "").trim();
          let liveItem = null;
          if (existingCardItemId) {
            try {
              const gi = await callEbayTradingApi(
                env,
                "GetItem",
                `<ItemID>${xmlEscape(existingCardItemId)}</ItemID><DetailLevel>ReturnAll</DetailLevel><IncludeItemSpecifics>true</IncludeItemSpecifics>`
              );
              const primaryCatBlock = extractXmlTag(gi.xml, "PrimaryCategory");
              const picBlock = extractXmlTag(gi.xml, "PictureDetails");
              const shipBlock = extractXmlTag(gi.xml, "ShippingDetails");
              liveItem = {
                itemId: existingCardItemId,
                listingStatus: extractXmlTag(gi.xml, "ListingStatus"),
                categoryId: extractXmlTag(primaryCatBlock, "CategoryID"),
                title: xmlUnescape(extractXmlTag(gi.xml, "Title")),
                description: xmlUnescape(extractXmlTag(gi.xml, "Description")),
                price: extractXmlTag(gi.xml, "StartPrice"),
                shippingService: extractXmlTag(shipBlock, "ShippingService"),
                pictureUrls: extractAllXmlBlocks(picBlock, "PictureURL").map((u) => xmlUnescape(u).trim()).filter((u) => u.startsWith("https://")),
              };
            } catch (_) {}
          }

          if (body.endSupersededItemId && !dryRun) {
            const oldId = String(body.endSupersededItemId).trim();
            if (oldId && oldId !== existingCardItemId) {
              try {
                const oldGi = await callEbayTradingApi(
                  env,
                  "GetItem",
                  `<ItemID>${xmlEscape(oldId)}</ItemID><DetailLevel>ReturnAll</DetailLevel>`
                );
                const oldStatus = extractXmlTag(oldGi.xml, "ListingStatus");
                const oldCat = extractXmlTag(extractXmlTag(oldGi.xml, "PrimaryCategory"), "CategoryID");
                if (oldStatus === "Active" && oldCat && oldCat !== "183050") {
                  await endEbayListing(env, oldId, "OtherListingError");
                  results.endedSupersededItemId = oldId;
                  results.endedSupersededCategoryId = oldCat;
                } else {
                  results.endedSupersededSkipped = `${oldStatus || "Unknown"}/Cat${oldCat || "?"}`;
                }
              } catch (endErr) {
                results.warnings.push(`endSupersededItemId(${oldId}) warning: ${endErr?.message || endErr}`);
              }
            }
          }

          if (
            body.skipIfAlready183050 &&
            liveItem &&
            liveItem.listingStatus === "Active" &&
            liveItem.categoryId === "183050" &&
            liveItem.shippingService === "US_eBayStandardEnvelope"
          ) {
            results.skipped = true;
            results.itemId = existingCardItemId;
            results.cardItemId = existingCardItemId;
            results.ebayUrl = `https://www.ebay.com/itm/${existingCardItemId}`;
            results.categoryId = "183050";
            results.shippingService = liveItem.shippingService;
            results.previousCardItemId = existingCardItemId;
            results.previousCategoryId = liveItem.categoryId;
            results.migrated = false;
          } else {
            let candidateCardUrls = Array.isArray(body.cardImages) && body.cardImages.length > 0
              ? body.cardImages
              : collectR2(["IMG_CARD_F", "IMG_CARD_R", "IMG_CTX_1", "IMG_CTX_2", "IMG_GROUP_SHOT", "IMG_PKG_F_CARD_ONLY"], { cardBackFallback: true });
            if (candidateCardUrls.length === 0 && liveItem?.pictureUrls?.length) {
              candidateCardUrls = liveItem.pictureUrls;
            }
            if (candidateCardUrls.length === 0 && Array.isArray(batch.images) && batch.images.length > 0) {
              candidateCardUrls = batch.images.filter((u) => typeof u === "string" && u.startsWith("https://"));
            }
            const rawCardPhotos = await ensureR2Urls(candidateCardUrls);
            if (rawCardPhotos.length === 0) return jsonResp({ ok: false, success: false, error: "Card-Only listing requires at least 1 photo (IMG_CARD_F / IMG_CARD_R)." }, 400);
            const cardPhotos = await ensureEbayEpsUrls(env, rawCardPhotos);
            results.pictureUrls = cardPhotos;
            results.photoCount = cardPhotos.length;
            const effectiveCardPrice = Number(body.cardPrice || batch.cardOnlyPrice || liveItem?.price || batch.price || 14.99).toFixed(2);
            const cardTitle = String(body.cardTitle || batch.cardTitle || liveItem?.title || `${batch.theme || "Custom"} ${batch.model || "Car"} Collector Card Only`).slice(0, 80);
            const effectiveBaseDesc = body.descriptionHtml || batch.storyHtml || liveItem?.description || baseDesc;
            const linkedCarId = body.carItemId || batch.ebayItemId || null;
            const activeCarId = (body.carItemId || packagedQty > 0) && linkedCarId ? linkedCarId : null;
            const cardDesc = buildCardDescriptionWithCarLink(effectiveBaseDesc, activeCarId);

            const needsCategoryRecreate = Boolean(
              !dryRun &&
              existingCardItemId &&
              liveItem &&
              liveItem.categoryId &&
              liveItem.categoryId !== "183050"
            );
            const isEndedOrMissing = Boolean(
              existingCardItemId &&
              liveItem &&
              liveItem.listingStatus &&
              liveItem.listingStatus !== "Active"
            );

            if (body.forceRecreate || body.clearCardItemId || needsCategoryRecreate || isEndedOrMissing) {
              if (!dryRun && existingCardItemId && (!liveItem || liveItem.listingStatus === "Active")) {
                await endEbayListing(env, existingCardItemId, "OtherListingError").catch((endErr) => {
                  results.warnings.push(`EndFixedPriceItem(${existingCardItemId}) warning: ${endErr?.message || endErr}`);
                });
              }
              batch.cardOnlyEbayItemId = "";
            }

            const buildCardItemXml = (withItemId) => `<Item>
              ${withItemId ? `<ItemID>${xmlEscape(batch.cardOnlyEbayItemId)}</ItemID>` : `<SKU>${xmlEscape(`${dropId}-CARD`)}</SKU>`}
              <Title>${xmlEscape(cardTitle)}</Title>
              <Description><![CDATA[${cardDesc}]]></Description>
              <PrimaryCategory><CategoryID>183050</CategoryID></PrimaryCategory>
              <StartPrice currencyID="USD">${effectiveCardPrice}</StartPrice>
              <Quantity>3</Quantity>
              <Country>US</Country>
              <Currency>USD</Currency>
              <Location>${xmlEscape(locationText)}</Location>
              <PostalCode>${xmlEscape(postalCode)}</PostalCode>
              <DispatchTimeMax>${dispatchDays}</DispatchTimeMax>
              <ListingDuration>GTC</ListingDuration>
              <ListingType>FixedPriceItem</ListingType>
              <ConditionID>4000</ConditionID>
              <ConditionDescriptors>
                <ConditionDescriptor>
                  <Name>40001</Name>
                  <Value>400010</Value>
                </ConditionDescriptor>
              </ConditionDescriptors>
              <ItemSpecifics>
                <NameValueList><Name>Franchise</Name><Value>Hot Wheels</Value></NameValueList>
                <NameValueList><Name>Type</Name><Value>Non-Sport Trading Card</Value></NameValueList>
                <NameValueList><Name>Manufacturer</Name><Value>Neon Llama Garage</Value></NameValueList>
              </ItemSpecifics>
              <ShippingDetails>
                <ShippingType>Flat</ShippingType>
                <ShippingServiceOptions>
                  <ShippingServicePriority>1</ShippingServicePriority>
                  <ShippingService>US_eBayStandardEnvelope</ShippingService>
                  <ShippingServiceCost currencyID="USD">2.00</ShippingServiceCost>
                </ShippingServiceOptions>
              </ShippingDetails>
              <ShippingPackageDetails>
                <ShippingPackage>Letter</ShippingPackage>
                <WeightMajor>0</WeightMajor>
                <WeightMinor>2</WeightMinor>
                <PackageLength>11</PackageLength>
                <PackageWidth>6</PackageWidth>
                <PackageDepth>0.25</PackageDepth>
              </ShippingPackageDetails>
              <ReturnPolicy>
                <ReturnsAcceptedOption>ReturnsAccepted</ReturnsAcceptedOption>
                <RefundOption>MoneyBack</RefundOption>
                <ReturnsWithinOption>Days_30</ReturnsWithinOption>
                <ShippingCostPaidByOption>Buyer</ShippingCostPaidByOption>
              </ReturnPolicy>
              <PictureDetails>${cardPhotos.map((u) => `<PictureURL>${xmlEscape(u)}</PictureURL>`).join("")}</PictureDetails>
            </Item>`;

            const isRevise = Boolean(!dryRun && batch.cardOnlyEbayItemId);
            let callName = dryRun ? "VerifyAddFixedPriceItem" : (isRevise ? "ReviseFixedPriceItem" : "AddFixedPriceItem");
            let resObj;
            try {
              resObj = await callEbayTradingApi(env, callName, buildCardItemXml(isRevise));
            } catch (reviseErr) {
              const msg = String(reviseErr?.message || "");
              const isCategoryOrLockErr = isRevise && /category|condition|cannot be changed|not allowed|ended|not active|21916|21919|240\b|302\b/i.test(msg);
              if (!isCategoryOrLockErr) throw reviseErr;
              await endEbayListing(env, batch.cardOnlyEbayItemId, "OtherListingError").catch(() => {});
              results.warnings.push(`Recreated Card-Only listing in Category 183050 after ReviseFixedPriceItem error: ${msg}`);
              callName = "AddFixedPriceItem";
              resObj = await callEbayTradingApi(env, callName, buildCardItemXml(false));
            }
            const itemId = extractXmlTag(resObj.xml, "ItemID");
            if (resObj.warnings?.length) results.warnings.push(...resObj.warnings);
            if (itemId && itemId !== "0") {
              results.itemId = itemId;
              results.ebayUrl = `https://www.ebay.com/itm/${itemId}`;
            }
            results.categoryId = "183050";
            results.shippingService = "US_eBayStandardEnvelope";
            results.previousCardItemId = existingCardItemId || null;
            results.previousCategoryId = liveItem?.categoryId || null;
            results.migrated = Boolean(existingCardItemId && itemId && itemId !== existingCardItemId);
            if (!dryRun && itemId && itemId !== "0") {
              batch.cardOnlyEbayItemId = itemId;
              batch.unitProgress.cardsListed = 3;
              results.cardItemId = itemId;
              results.cardsListed = 3;
            }
          }
        }

        // 2. Packaged Car Listing (CategoryID 222, Quantity Math.min(3, packagedQty))
        if ((target === "car" || target === "both") && packagedQty > 0) {
          const rawCarPhotos = await ensureR2Urls(Array.isArray(body.carImages) && body.carImages.length > 0 ? body.carImages : collectR2(["IMG_PKG_F", "IMG_PKG_ANG2", "IMG_PKG_ANG3", "IMG_CTX_1_PKG", "IMG_CTX_2", "IMG_CARD_R", "IMG_GROUP_SHOT"]));
          if (rawCarPhotos.length === 0) return jsonResp({ ok: false, success: false, error: "Packaged Car listing requires at least 1 photo (IMG_PKG_F / IMG_GLORY)." }, 400);
          const carPhotos = await ensureEbayEpsUrls(env, rawCarPhotos);
          const carTitle = String(body.carTitle || batch.ebayTitle || `${batch.theme || "Custom"} ${batch.model || "Car"} Packaged 1/64`).slice(0, 80);
          const carDesc = buildCarDescriptionWithCardLink(baseDesc, batch.cardOnlyEbayItemId, cardPrice);
          const qty = Math.min(3, packagedQty);
          const isRevise = Boolean(!dryRun && batch.ebayItemId);
          const callName = dryRun ? "VerifyAddFixedPriceItem" : (isRevise ? "ReviseFixedPriceItem" : "AddFixedPriceItem");
          const itemXml = `<Item>
            ${isRevise ? `<ItemID>${xmlEscape(batch.ebayItemId)}</ItemID>` : ""}
            <Title>${xmlEscape(carTitle)}</Title>
            <Description><![CDATA[${carDesc}]]></Description>
            <PrimaryCategory><CategoryID>180506</CategoryID></PrimaryCategory>
            <StartPrice currencyID="USD">${carPrice}</StartPrice>
            <Quantity>${qty}</Quantity>
            <Country>US</Country>
            <Currency>USD</Currency>
            <Location>${xmlEscape(locationText)}</Location>
            <PostalCode>${xmlEscape(postalCode)}</PostalCode>
            <DispatchTimeMax>${dispatchDays}</DispatchTimeMax>
            <ListingDuration>GTC</ListingDuration>
            <ListingType>FixedPriceItem</ListingType>
            <ConditionID>1000</ConditionID>
            <ItemSpecifics>
              <NameValueList><Name>Brand</Name><Value>Neon Llama Garage</Value></NameValueList>
              <NameValueList><Name>Scale</Name><Value>1:64</Value></NameValueList>
              <NameValueList><Name>Vehicle Make</Name><Value>${xmlEscape(inferVehicleMake(batch.model))}</Value></NameValueList>
              <NameValueList><Name>Series</Name><Value>${xmlEscape(batch.theme || "Custom Series")}</Value></NameValueList>
            </ItemSpecifics>
            <ShippingDetails>
              <ShippingType>Flat</ShippingType>
              <ShippingServiceOptions>
                <ShippingServicePriority>1</ShippingServicePriority>
                <ShippingService>USPSFirstClass</ShippingService>
                <ShippingServiceCost currencyID="USD">0.00</ShippingServiceCost>
                <FreeShipping>true</FreeShipping>
              </ShippingServiceOptions>
            </ShippingDetails>
            <ReturnPolicy>
              <ReturnsAcceptedOption>ReturnsAccepted</ReturnsAcceptedOption>
              <RefundOption>MoneyBack</RefundOption>
              <ReturnsWithinOption>Days_30</ReturnsWithinOption>
              <ShippingCostPaidByOption>Buyer</ShippingCostPaidByOption>
            </ReturnPolicy>
            <PictureDetails>${carPhotos.map((u) => `<PictureURL>${xmlEscape(u)}</PictureURL>`).join("")}</PictureDetails>
          </Item>`;
          const resObj = await callEbayTradingApi(env, callName, itemXml);
          const itemId = extractXmlTag(resObj.xml, "ItemID");
          if (resObj.warnings?.length) results.warnings.push(...resObj.warnings);
          if (itemId && itemId !== "0") {
            results.itemId = itemId;
            results.ebayUrl = `https://www.ebay.com/itm/${itemId}`;
          }
          if (!dryRun && itemId && itemId !== "0") {
            batch.ebayItemId = itemId;
            batch.unitProgress.packagedListed = qty;
            results.carItemId = itemId;
            results.packagedListed = qty;
            // Inject live car cross-link into Card-Only listing if it exists (preserving Card-Only HTML!)
            if (batch.cardOnlyEbayItemId && target !== "both") {
              try {
                const cardGi = await callEbayTradingApi(
                  env,
                  "GetItem",
                  `<ItemID>${xmlEscape(batch.cardOnlyEbayItemId)}</ItemID><DetailLevel>ReturnAll</DetailLevel>`
                );
                const liveCardDesc = xmlUnescape(extractXmlTag(cardGi.xml, "Description"));
                if (liveCardDesc) {
                  const updatedCardDesc = buildCardDescriptionWithCarLink(liveCardDesc, batch.ebayItemId);
                  await callEbayTradingApi(env, "ReviseFixedPriceItem", `<Item><ItemID>${xmlEscape(batch.cardOnlyEbayItemId)}</ItemID><Description><![CDATA[${updatedCardDesc}]]></Description></Item>`).catch(() => {});
                }
              } catch (_) {}
            }
          }
        }

        if (!dryRun) {
          batch.section = "active";
          batch.status = "Active";
          batch.totalStock = target === "car" ? packagedQty : Math.max(3, parseInt(batch.totalStock || 0, 10));
          batch.price = Number(target === "car" ? carPrice : cardPrice);
          if (Array.isArray(body.imageUrls) && body.imageUrls.length > 0) {
            if (target === "car") batch.hero = body.imageUrls[0];
            const prevImages = Array.isArray(batch.images) ? batch.images : [];
            batch.images = [...new Set([...body.imageUrls, ...prevImages])];
          }
          await env.NLG_DB.put("batches_v1", JSON.stringify(batches));
        }
        return jsonResp(results);
      } catch (err) {
        return jsonResp({ ok: false, success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 3B. AUTOMATED 4-REEL VIDEO PIPELINE (DISPATCH GITHUB ACTIONS FFMPEG)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/generate-reels" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const batchId = String(body.batchId || "").trim();
        if (!batchId) return jsonResp({ ok: false, error: "Missing batchId" }, 400);

        const ghToken = env.GITHUB_TOKEN || env.GH_PAT || env.GH_WORKFLOW_TOKEN;
        if (!ghToken) {
          return jsonResp({ ok: false, error: "GITHUB_TOKEN secret not configured on Worker" }, 500);
        }

        const repo = env.GITHUB_REPO || "neonllamagarage/neon-llama-garage";
        const ref = env.GITHUB_REF || "main";
        const ghResp = await fetch(
          `https://api.github.com/repos/${repo}/actions/workflows/generate-reels.yml/dispatches`,
          {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${ghToken}`,
              "Accept": "application/vnd.github+json",
              "User-Agent": "NeonLlamaGarage-Worker",
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              ref,
              inputs: {
                batchId,
                driveFolderId: String(body.driveFolderId || ""),
                model: String(body.model || ""),
                theme: String(body.theme || "")
              }
            })
          }
        );

        if (!ghResp.ok) {
          const errText = await ghResp.text();
          return jsonResp({ ok: false, error: `GitHub dispatch failed (${ghResp.status}): ${errText}` }, 502);
        }

        return jsonResp({ ok: true, dispatched: true, batchId, workflow: "generate-reels.yml" });
      } catch (err) {
        return jsonResp({ ok: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 4. 1-CLICK DEPLOY DROP + DRIVE->R2 PROMOTION + STRIPE + CHRONOS SCHEDULE
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/deploy-drop" && request.method === "POST") {
      try {
        if (!env.NLG_DB) return jsonResp({ success: false, error: "NLG_DB KV not bound" }, 503);
        const payload = await request.json();
        const batchId = payload.id;
        if (!batchId) return jsonResp({ success: false, error: "Missing batch id" }, 400);

        const existingBatches = (await env.NLG_DB.get("batches_v1", "json")) || [];
        const existingBatch = existingBatches.find((x) => x.id === batchId) || {};
        const mergedInput = { ...existingBatch, ...payload };

        const stageOnly = Boolean(payload.stageOnly);
        const totalStock = Math.max(1, parseInt(mergedInput.totalStock ?? mergedInput.plannedTotal ?? 10, 10));
        const plannedTotal = Math.max(totalStock, parseInt(mergedInput.plannedTotal ?? totalStock, 10));
        const plannedChase = parseInt(mergedInput.plannedChase ?? 0, 10);
        const priceUsd = parseFloat(mergedInput.price || 50);
        const title = mergedInput.title || `Neon Llama Garage "${mergedInput.theme}" ${mergedInput.model} Custom 1/64`;
        const ebayTitle = (mergedInput.ebayTitle || "").trim();

        // Auto-promote ALL final IMG_* photos from Google Drive to R2 (pure-white-bg & front blister first!)
        const cleanSlug = `${mergedInput.theme || "Custom"}_${mergedInput.model || "Car"}`.replace(/[^a-zA-Z0-9]+/g, "_");
        const pa = mergedInput.pipelineAssets || {};
        const promoTags = [
          "IMG_PKG_WHT", "IMG_PKG_F", "IMG_LOOSE", "IMG_TOP", "IMG_DCL_CU",
          "IMG_PKG_CU", "IMG_PKG_R", "IMG_PKG_GRP", "IMG_GROUP",
          "IMG_SET_P", "IMG_SET_L", "IMG_CHASE_P", "IMG_CHASE_L", "IMG_OTHER",
        ];
        const candidatePhotos = [];
        for (const t of promoTags) {
          const vals = Array.isArray(pa[t]) ? pa[t] : pa[t] ? [pa[t]] : [];
          for (let idx = 0; idx < vals.length; idx++) {
            if (vals[idx]) candidatePhotos.push({ tag: t, idx, url: vals[idx] });
          }
        }
        // Also harvest any IMG_* tagged JPEG/PNG files from driveFiles not already in candidatePhotos
        if (Array.isArray(mergedInput.driveFiles)) {
          mergedInput.driveFiles.forEach((df, i) => {
            if (df?.id && /^IMG_/i.test(df.tag || "") && /^image\//i.test(df.mime || "")) {
              const thumb = df.thumb || `https://drive.google.com/thumbnail?id=${df.id}&sz=w1600`;
              if (!candidatePhotos.some((c) => c.url.includes(df.id))) {
                candidatePhotos.push({ tag: df.tag, idx: i, url: thumb });
              }
            }
          });
        }
        if (Array.isArray(mergedInput.images)) {
          mergedInput.images.forEach((u, i) => {
            if (u && !candidatePhotos.some((c) => c.url === u)) candidatePhotos.push({ tag: "IMG_OTHER", idx: i, url: u });
          });
        }

        const r2Gallery = [];
        let promotedHero = mergedInput.heroImg || mergedInput.hero || "";
        let driveFetchCount = 0;
        const seenDriveIds = new Set();

        for (const item of candidatePhotos) {
          if (item.url.startsWith("https://media.neonllamagarage.com/")) {
            if (!r2Gallery.includes(item.url)) r2Gallery.push(item.url);
            if ((item.tag === "IMG_PKG_WHT" || item.tag === "IMG_LOOSE") && !promotedHero.startsWith("https://media.")) {
              promotedHero = item.url;
            }
          } else if (env.MEDIA_BUCKET && item.url.includes("drive.google.com/thumbnail") && driveFetchCount < 10) {
            const idMatch = item.url.match(/[?&]id=([^&]+)/);
            const driveId = idMatch ? idMatch[1] : item.url;
            if (seenDriveIds.has(driveId)) continue;
            seenDriveIds.add(driveId);
            driveFetchCount++;

            try {
              const hiResUrl = item.url.replace(/sz=w\d+/, "sz=w1600");
              const imgResp = await fetch(hiResUrl);
              if (imgResp.ok && (imgResp.headers.get("content-type") || "").startsWith("image/")) {
                const key = `${cleanSlug}_${item.tag}_${driveId.slice(0, 8)}.jpg`;
                await env.MEDIA_BUCKET.put(key, await imgResp.arrayBuffer(), {
                  httpMetadata: { contentType: imgResp.headers.get("content-type") || "image/jpeg" },
                });
                const pubUrl = `https://media.neonllamagarage.com/${key}`;
                if (!r2Gallery.includes(pubUrl)) r2Gallery.push(pubUrl);
                if (item.tag === "IMG_PKG_WHT" || (!promotedHero.startsWith("https://media.") && item.tag === "IMG_LOOSE")) {
                  promotedHero = pubUrl;
                }
              }
            } catch (_) {}
          }
        }
        const finalImages = r2Gallery.length > 0 ? r2Gallery : mergedInput.images || [];
        const finalHero =
          (promotedHero && promotedHero.startsWith("https://media.") ? promotedHero : "") ||
          finalImages[0] ||
          promotedHero ||
          "";

        // Auto-promote edited Drive reels ([VID_TEASER], [VID_REVEAL], [VID_LAUNCH]) to R2 if present!
        const reelMap = {
          teaserVideoUrl: ["VID_TEASER"],
          revealVideoUrl: ["VID_REVEAL"],
          launchVideoUrl: ["VID_LAUNCH"],
        };
        const resolvedReels = {
          teaserVideoUrl: mergedInput.teaserVideoUrl || "",
          revealVideoUrl: mergedInput.revealVideoUrl || "",
          launchVideoUrl: mergedInput.launchVideoUrl || "",
        };
        if (env.MEDIA_BUCKET && Array.isArray(mergedInput.driveFiles)) {
          for (const [prop, tags] of Object.entries(reelMap)) {
            if (resolvedReels[prop] && resolvedReels[prop].startsWith("https://media.neonllamagarage.com/")) continue;
            const matchVid = mergedInput.driveFiles.find(
              (df) => df?.id && tags.includes(String(df.tag || "").toUpperCase()) && /video/i.test(df.mime || "")
            );
            if (matchVid) {
              try {
                const dlUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(matchVid.id)}`;
                const vidResp = await fetch(dlUrl, { redirect: "follow" });
                if (vidResp.ok && (vidResp.headers.get("content-type") || "").includes("video")) {
                  const vKey = `${cleanSlug}_${tags[0]}_${matchVid.id.slice(0, 8)}.mp4`;
                  await env.MEDIA_BUCKET.put(vKey, vidResp.body, { httpMetadata: { contentType: "video/mp4" } });
                  resolvedReels[prop] = `https://media.neonllamagarage.com/${vKey}`;
                }
              } catch (_) {}
            }
          }
        }

        // Auto-create Hard-Capped Stripe Payment Link if none supplied (or sync existing cap!)
        let stripeLink = (mergedInput.stripeLink || "").trim();
        if ((!stripeLink || payload.forceNewStripeLink) && env.STRIPE_SECRET_KEY) {
          stripeLink = await createHardCappedStripePaymentLink(env.STRIPE_SECRET_KEY, {
            batchId,
            title,
            priceUsd,
            maxUnits: totalStock,
            heroImg: finalHero,
          });
        }

        // Provably Fair Chase SHA-256 Commitment (matches legacy Pike-XXXX Salt + Win_Num + Hash)
        let chaseWinNum = mergedInput.winNum || null;
        let chaseSalt = mergedInput.salt || null;
        let chaseHash = mergedInput.chaseHash || null;
        if (plannedChase > 0 && !chaseHash) {
          const randArr = new Uint32Array(2);
          crypto.getRandomValues(randArr);
          chaseWinNum = (randArr[0] % plannedTotal) + 1;
          chaseSalt = "Pike-" + randArr[1].toString(16).toUpperCase().padStart(8, "0");
          const digest = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(`Winning Unit #${chaseWinNum} | Salt: ${chaseSalt}`)
          );
          chaseHash = Array.from(new Uint8Array(digest))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
        }

        const launchMs = mergedInput.launchDate ? new Date(mergedInput.launchDate).getTime() : Date.now() + 72 * 3600 * 1000;
        const launchIso = new Date(launchMs).toISOString();

        let found = false;
        const nextSection = stageOnly ? "wip" : "active";
        const nextStatus = stageOnly ? "Staged: Ready for Reels" : "Ready";
        const nextQty = stageOnly ? `${totalStock} Staged` : `${totalStock} In Stock`;

        const savedRecord = {
          ...mergedInput,
          ...resolvedReels,
          section: nextSection,
          status: nextStatus,
          qty: nextQty,
          totalStock,
          plannedTotal,
          plannedChase,
          winNum: plannedChase > 0 ? chaseWinNum : null,
          salt: plannedChase > 0 ? chaseSalt : null,
          chaseHash: plannedChase > 0 ? chaseHash : null,
          price: priceUsd,
          minPrice: priceUsd,
          title,
          ebayTitle: ebayTitle || mergedInput.ebayTitle || "",
          stripeLink,
          launchDate: stageOnly ? (payload.launchDate || existingBatch.launchDate || null) : launchIso,
          lastPromoAt: stageOnly ? (existingBatch.lastPromoAt || null) : launchIso,
          images: finalImages,
          heroImg: finalHero,
          hero: finalHero,
          heroPhoto: finalHero,
          socialCopy: payload.socialCopy || existingBatch.socialCopy || {},
        };
        delete savedRecord.stageOnly;
        delete savedRecord.forceNewStripeLink;

        const updatedBatches = existingBatches.map((b) => {
          if (b.id !== batchId) return b;
          found = true;
          return savedRecord;
        });
        if (!found) updatedBatches.unshift(savedRecord);
        await env.NLG_DB.put("batches_v1", JSON.stringify(updatedBatches));

        if (env.STRIPE_SECRET_KEY && stripeLink) {
          ctx.waitUntil(syncStripeCapForBatch(env.STRIPE_SECRET_KEY, savedRecord));
        }

        // STAGE-ONLY MODE: Stop here so storefront stays hidden & Chronos stays unarmed until reels are ready!
        if (stageOnly) {
          return jsonResp({
            success: true,
            staged: true,
            batchId,
            stripeLink,
            heroImg: finalHero,
            r2PhotoCount: finalImages.length,
            images: finalImages,
            resolvedReels,
          });
        }

        // Compile Chronos Social Auto-Post Schedule into schedule_v1 KV
        const existingSchedule = ((await env.NLG_DB.get("schedule_v1", "json")) || []).filter(
          (ev) => !(ev.batchId === batchId && ev.status === "PENDING")
        );

        const sc = savedRecord.socialCopy || {};
        const newEvents = [
          {
            id: `EVT-${batchId}-TEASER`,
            batchId,
            theme: savedRecord.theme,
            model: savedRecord.model,
            phase: "TEASER",
            scheduledAt: new Date(launchMs - 72 * 3600 * 1000).toISOString(),
            status: "PENDING",
            mediaUrl: resolvedReels.teaserVideoUrl || finalHero,
            copy: sc.teaser || {},
          },
          {
            id: `EVT-${batchId}-REVEAL`,
            batchId,
            theme: savedRecord.theme,
            model: savedRecord.model,
            phase: "REVEAL",
            scheduledAt: new Date(launchMs - 24 * 3600 * 1000).toISOString(),
            status: "PENDING",
            mediaUrl: resolvedReels.revealVideoUrl || finalHero,
            copy: sc.reveal || {},
          },
          {
            id: `EVT-${batchId}-VIP`,
            batchId,
            theme: savedRecord.theme,
            model: savedRecord.model,
            phase: "T-1h_VIP",
            scheduledAt: new Date(launchMs - 1 * 3600 * 1000).toISOString(),
            status: "PENDING",
            stripeLink,
            title,
            heroImg: finalHero,
          },
          {
            id: `EVT-${batchId}-LAUNCH`,
            batchId,
            theme: savedRecord.theme,
            model: savedRecord.model,
            phase: "OMNI_LAUNCH",
            scheduledAt: launchIso,
            status: "PENDING",
            mediaUrl: resolvedReels.launchVideoUrl || finalHero,
            stripeLink,
            copy: sc.launch || {},
          },
          {
            id: `EVT-${batchId}-MARKETPLACE`,
            batchId,
            theme: savedRecord.theme,
            model: savedRecord.model,
            phase: "MARKETPLACE_SYNC",
            scheduledAt: new Date(launchMs + 72 * 3600 * 1000).toISOString(),
            status: "PENDING",
            price: priceUsd,
            copy: sc.launch || {},
          },
          {
            id: `EVT-${batchId}-ARCHIVE`,
            batchId,
            theme: savedRecord.theme,
            model: savedRecord.model,
            phase: "ARCHIVE_SWEEP",
            scheduledAt: new Date(launchMs + 18 * 24 * 3600 * 1000).toISOString(),
            status: "PENDING",
          },
        ];

        const mergedSchedule = [...existingSchedule, ...newEvents].sort(
          (a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime()
        );
        await env.NLG_DB.put("schedule_v1", JSON.stringify(mergedSchedule));

        ctx.waitUntil(
          sendTelegramAlert(
            env,
            `🚀 *DROP ARMED IN CHRONOS*\n*${batchId}: ${savedRecord.theme} (${savedRecord.model})*\n• Stock: ${totalStock} (${plannedChase} Chase) @ $${priceUsd}\n• Launch: ${new Date(launchMs).toUTCString()}\n• Stripe: ${stripeLink || "Manual"}\n• 6 Lifecycle & Social Events Queued`
          )
        );

        return jsonResp({ success: true, batchId, stripeLink, heroImg: finalHero, scheduledEvents: newEvents });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 5. LIVE CHRONOS TIMELINE & MANUAL TRIGGER
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/chronos-timeline" && request.method === "GET") {
      if (!env.NLG_DB) return jsonResp({ success: false, alerts: [], timeline: [] });
      const schedule = (await env.NLG_DB.get("schedule_v1", "json")) || [];
      const alerts = schedule.filter((e) => e.status === "FAILED");
      return jsonResp({ success: true, alerts, timeline: schedule });
    }

    if (url.pathname === "/api/chronos-run-now" && request.method === "POST") {
      const report = await processChronosQueue(env, { force: true });
      return jsonResp({ success: true, ...report });
    }

    // -------------------------------------------------------------------------
    // 6. CRM WAITLIST / CONTACT (SAVES TO KV + TELEGRAM + SILENT GAS GMAIL RELAY!)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/crm" && request.method === "POST") {
      try {
        const body = await request.json();
        if (env.NLG_DB) {
          const list = (await env.NLG_DB.get("crm_v1", "json")) || [];
          if (body.email && !list.some((x) => String(x.email).toLowerCase() === String(body.email).toLowerCase())) {
            list.push({ ...body, createdAt: new Date().toISOString() });
            await env.NLG_DB.put("crm_v1", JSON.stringify(list));
          }
        }
        // Silently relay to existing GAS Gmail node so Welcome / Contact emails keep firing from neonllamagarage@gmail.com!
        ctx.waitUntil(
          fetch(LEGACY_GAS_EMAIL_RELAY, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify(body),
          }).catch(() => {})
        );
        ctx.waitUntil(
          sendTelegramAlert(
            env,
            `📬 *NEW ${String(body.type || "CRM").toUpperCase()}*\n• Email: ${body.email || "N/A"}\n• Car/Msg: ${body.batchId || body.message || "VIP List"}`
          )
        );
        return jsonResp({ success: true });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 7. STRIPE WEBHOOK (METADATA + LEGACY LINK/TITLE FALLBACK + SOLD-OUT POST!)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/stripe-webhook" && request.method === "POST") {
      try {
        const evt = await request.json();
        if (evt.type === "checkout.session.completed" && env.NLG_DB) {
          const session = evt.data?.object || {};
          const batches = (await env.NLG_DB.get("batches_v1", "json")) || [];

          let batchId = session.metadata?.batchId || "";
          let qtyBought = parseInt(session.metadata?.qty || "1", 10) || 1;

          // Fallback A: Match legacy buy.stripe.com Payment Link ID via Stripe API!
          if (!batchId && session.payment_link && env.STRIPE_SECRET_KEY) {
            try {
              const plResp = await fetch(`https://api.stripe.com/v1/payment_links/${session.payment_link}`, {
                headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
              });
              if (plResp.ok) {
                const plData = await plResp.json();
                const plUrl = plData.url || "";
                const metaId = plData.metadata?.batchId;
                if (metaId) {
                  batchId = metaId;
                } else if (plUrl) {
                  const byUrl = batches.find((b) => b.stripeLink && b.stripeLink.split("?")[0] === plUrl.split("?")[0]);
                  if (byUrl) batchId = byUrl.id;
                }
              }
            } catch (_) {}
          }

          // Fallback B: Match Checkout Session line_items product name against batch theme/model!
          if (!batchId && session.id && env.STRIPE_SECRET_KEY) {
            try {
              const liResp = await fetch(`https://api.stripe.com/v1/checkout/sessions/${session.id}/line_items`, {
                headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
              });
              if (liResp.ok) {
                const liData = await liResp.json();
                const firstItem = liData.data?.[0];
                if (firstItem?.quantity) qtyBought = firstItem.quantity;
                const desc = String(firstItem?.description || "").toLowerCase();
                if (desc) {
                  const byTitle = batches.find(
                    (b) =>
                      (b.title && desc.includes(b.title.toLowerCase().slice(0, 18))) ||
                      (b.theme && b.model && desc.includes(b.theme.toLowerCase()) && desc.includes(b.model.replace(/'/g, "").toLowerCase().split(" ").pop()))
                  );
                  if (byTitle) batchId = byTitle.id;
                }
              }
            } catch (_) {}
          }

          if (batchId) {
            let soldBatch = null;
            let remaining = 0;
            const updated = batches.map((b) => {
              if (b.id !== batchId) return b;
              remaining = Math.max(0, (parseInt(b.totalStock ?? 1, 10) || 1) - qtyBought);
              const isSoldOut = remaining <= 0;
              soldBatch = {
                ...b,
                totalStock: remaining,
                section: isSoldOut ? "vault" : b.section,
                status: isSoldOut ? "Sold" : b.status,
                qty: isSoldOut ? "0 Available (Vaulted)" : `${remaining} In Stock`,
                soldOutAt: isSoldOut ? new Date().toISOString() : b.soldOutAt,
                ebayStatus: isSoldOut && b.ebayStatus === "ACTIVE" ? "ENDED_SOLDOUT" : b.ebayStatus,
              };
              return soldBatch;
            });

            await env.NLG_DB.put("batches_v1", JSON.stringify(updated));

            if (soldBatch) {
              // If final unit just sold on NLG.com while eBay had a scarcity-drip unit open, end eBay immediately!
              if (remaining <= 0 && soldBatch.ebayItemId) {
                ctx.waitUntil(endEbayListing(env, soldBatch.ebayItemId, "NotAvailable").catch(() => {}));
              }

              const buyerEmail = session.customer_details?.email || session.customer_email || "Collector";
              ctx.waitUntil(
                sendTelegramAlert(
                  env,
                  `💰 *SALE CONFIRMED!* (${soldBatch.id})\n*${soldBatch.theme} — ${soldBatch.model}*\n• Buyer: ${buyerEmail} (Qty: ${qtyBought})\n• Remaining Stock: *${remaining}*${remaining <= 0 ? "\n🏛️ *SOLD OUT — AUTO-MOVED TO THE VAULT & EBAY ENDED!*" : ""}`
                )
              );

              // Vision 2.0 Rule: Auto-fire SOLD OUT celebration post to Make.com when stock hits 0!
              if (remaining <= 0) {
                ctx.waitUntil(fireSoldOutSocialBlast(env, soldBatch));
              }
            }
          } else {
            ctx.waitUntil(
              sendTelegramAlert(
                env,
                `💳 *STRIPE SALE RECEIVED*\nSession ${session.id || ""} completed ($${((session.amount_total || 0) / 100).toFixed(2)}), but could not match batchId.`
              )
            );
          }
        }
        return jsonResp({ received: true });
      } catch (err) {
        return jsonResp({ error: err.message }, 400);
      }
    }

    // -------------------------------------------------------------------------
    // GEMINI AI ENDPOINTS
    // -------------------------------------------------------------------------
    const apiKey = env.GEMINI_API_KEY;
    if (!apiKey) {
      return jsonResp({ error: "GEMINI_API_KEY secret is not configured on the Cloudflare Worker." }, 500);
    }

    // 8. MULTIMODAL VISION 4-PHASE OMNICHANNEL COPY & COLLECTOR STORY GENERATOR
    if (url.pathname === "/api/generate-social-copy" && request.method === "POST") {
      try {
        const body = await request.json();
        const {
          batchId = "",
          theme = "Custom",
          model = "Hot Wheels",
          color = "Custom",
          totalStock = 8,
          plannedTotal = 8,
          plannedChase = 0,
          price = 50,
          photoUrls = [],
        } = body;

        // Gather up to 3 real product photos (Packaged Card + Loose Car + Decal Closeup) for Multimodal Vision!
        const candidateUrls = Array.isArray(photoUrls) ? [...photoUrls] : [];
        if (candidateUrls.length === 0 && batchId && env.NLG_DB) {
          const allB = (await env.NLG_DB.get("batches_v1", "json")) || [];
          const matched = allB.find((x) => x.id === batchId);
          if (matched) {
            const pa = matched.pipelineAssets || {};
            const pickTag = (t) => (Array.isArray(pa[t]) ? pa[t][0] : pa[t]);
            [
              pickTag("IMG_PKG_WHT") || pickTag("IMG_PKG_F"),
              pickTag("IMG_LOOSE"),
              pickTag("IMG_DCL_CU") || pickTag("IMG_TOP"),
              ...(Array.isArray(matched.images) ? matched.images.slice(0, 3) : []),
            ]
              .filter(Boolean)
              .forEach((u) => {
                if (!candidateUrls.includes(u)) candidateUrls.push(u);
              });
          }
        }

        const arrayBufToBase64 = (buf) => {
          const bytes = new Uint8Array(buf);
          let bin = "";
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          return btoa(bin);
        };

        const visionParts = [];
        const rawImageArrays = [];
        for (const rawUrl of candidateUrls.slice(0, 3)) {
          try {
            const fetchUrl = String(rawUrl).includes("drive.google.com/thumbnail")
              ? String(rawUrl).replace(/sz=w\d+/, "sz=w1000")
              : String(rawUrl);
            if (!fetchUrl.startsWith("https://")) continue;
            const imgRes = await fetch(fetchUrl);
            const ct = imgRes.headers.get("content-type") || "image/jpeg";
            if (imgRes.ok && ct.startsWith("image/")) {
              const buf = await imgRes.arrayBuffer();
              if (rawImageArrays.length < 2) rawImageArrays.push(Array.from(new Uint8Array(buf)));
              const b64 = arrayBufToBase64(buf);
              visionParts.push({ inlineData: { mimeType: ct.split(";")[0], data: b64 } });
            }
          } catch (_) {}
        }

        const chaseNum = parseInt(plannedChase, 10) || 0;
        const planNum = parseInt(plannedTotal, 10) || 8;
        const stockNum = parseInt(totalStock ?? planNum, 10) || planNum;
        const chaseInstruction =
          chaseNum > 0
            ? `EDITION & CHASE RULE: Total micro-batch built is ${planNum} numbered units (${stockNum} available in this online release), including ${chaseNum} ultra-rare Chase variant.`
            : `EDITION & NO-CHASE RULE: Total micro-batch built is strictly ${planNum} handcrafted units (${stockNum} available in this online release). CRITICAL: There is ZERO Chase variant in this release (0 Chase) — DO NOT mention chase cars, mystery pulls, or odds anywhere!`;

        const promptText = `You are the collector-obsessed creative director for Neon Llama Garage (a father-son custom 1/64 Hot Wheels diecast studio spanning Utah & Texas).
${visionParts.length > 0 ? "CAREFULLY INSPECT THE ATTACHED PRODUCT PHOTOS of this exact finished build and its custom blister card!" : ""}

Build Metadata:
• Batch ID: ${batchId || "Custom"}
• Theme / Edition Name: "${theme}"
• Base Casting: ${model}
• Base Finish Note: ${color}
• Direct Shop Price: $${price} at neonllamagarage.com
• ${chaseInstruction}

CRITICAL COPYWRITING RULES:
1. GROUND IN REAL VISUAL DETAILS: Describe the exact craftsmanship visible in the photos — wheel spoke style/finish & tire lettering (e.g., anodized rims, Goodyear rubber Real Riders), body finish, decal artwork across sides/hood/roof, window tint/interior, stance, and the bespoke artwork illustrated on the custom blister card! Never invent details that contradict the photos.
2. EVERGREEN TIMING: Never invent specific calendar dates (like "Sep 12"). Use crisp phase hooks ("72 Hours Out", "Behind the Build", "Drops Tomorrow @ 7PM CT", "LIVE NOW in the Vault at neonllamagarage.com").
3. STRICT CHARACTER LIMITS:
   • "title": <= 75 chars (Storefront & Stripe product title)
   • "ebayTitle": <= 80 chars (High-converting eBay search SEO title starting with "Custom Hot Wheels ${model}")
   • Every "x" post: <= 255 chars
   • Every "ytTitle": <= 68 chars (include #Shorts)

Return ONLY valid JSON with this exact structure:
{
  "visualBreakdown": "1 concise sentence listing the exact wheels/tires, decal graphics, glass/paint, and card art spotted in the photos",
  "title": "Neon Llama Garage collector title (<= 75 chars)",
  "ebayTitle": "Custom Hot Wheels ... SEO title (<= 80 chars)",
  "desc": "<p>Rich collector story paragraph 1 (visual presence & bespoke livery)</p><p>Paragraph 2 (wheel swap, stance, custom card art & father-son Utah/Texas craftsmanship)</p><p>Paragraph 3 (strictly limited micro-batch scarcity)</p>",
  "tags": "12 comma-separated collector SEO keywords",
  "socialCopy": {
    "teaser": { "ig": "T-72h moody macro teaser caption w/ hashtags", "fb": "FB teaser post", "x": "Punchy X teaser (<=255 chars)", "tt": "TikTok hook caption", "ytTitle": "YT Shorts Teaser Title #Shorts (<=68 chars)", "ytDesc": "YT Shorts teaser description w/ https://neonllamagarage.com" },
    "process": { "ig": "T-48h workshop build / UV decal / Real Riders swap ASMR caption w/ hashtags", "fb": "FB behind-the-build story post", "x": "Punchy X workshop build post (<=255 chars)", "tt": "TikTok custom Hot Wheels build ASMR caption", "ytTitle": "YT Shorts Build Process Title #Shorts (<=68 chars)", "ytDesc": "YT Shorts build description w/ https://neonllamagarage.com" },
    "reveal": { "ig": "T-24h full 360 + custom blister card reveal (drops tomorrow 7PM CT) w/ hashtags", "fb": "FB 24h full reveal post", "x": "X 24h reveal post (<=255 chars)", "tt": "TikTok 360 + blister reveal caption", "ytTitle": "YT Shorts Full Reveal Title #Shorts (<=68 chars)", "ytDesc": "YT Shorts reveal description w/ https://neonllamagarage.com" },
    "launch": { "ig": "LIVE NOW in the Vault! Link in bio / neonllamagarage.com caption w/ hashtags", "fb": "FB LIVE NOW launch post with https://neonllamagarage.com", "x": "X LIVE NOW post (<=255 chars)", "tt": "TikTok LIVE NOW caption", "ytTitle": "YT Shorts LIVE Drop Title #Shorts (<=68 chars)", "ytDesc": "YT Shorts live launch description w/ https://neonllamagarage.com", "pinTitle": "Pinterest Collector Pin Title", "pinDesc": "Pinterest rich SEO collector description" }
  }
}`;

        let parsed = null;
        let engineUsed = "gemini-2.5-flash-vision";

        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [...visionParts, { text: promptText }] }],
              generationConfig: { responseMimeType: "application/json" },
            }),
          }
        );

        if (resp.ok) {
          const gData = await resp.json();
          const rawText = gData.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
          const cleaned = rawText.replace(/```json/gi, "").replace(/```/gi, "").trim();
          parsed = JSON.parse(cleaned);
        } else if (env.AI) {
          // Automatic zero-downtime fallback to Cloudflare Workers AI Vision + Llama 3.3 70B when Gemini spend cap hits 429!
          engineUsed = "cloudflare-workers-ai-vision+llama-3.3-70b";
          let visionNotes = "";
          for (const imgArr of rawImageArrays) {
            try {
              const vOut = await env.AI.run("@cf/llava-hf/llava-1.5-7b-hf", {
                image: imgArr,
                prompt:
                  "Describe this custom 1:64 diecast car and blister card in detail: exact body color, decal graphics/text, wheel rim color & tire lettering, window tint, and blister card illustration.",
                max_tokens: 220,
              });
              if (vOut?.description) visionNotes += ` • ${vOut.description.trim()}\n`;
            } catch (_) {}
          }

          const cfResp = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
            messages: [
              {
                role: "system",
                content:
                  "You are an elite collector diecast copywriter for Neon Llama Garage. Output ONLY valid raw JSON with no markdown code fences. Every Instagram and Facebook caption MUST be rich 2-3 paragraph collector storytelling (80-150 words) with bullet highlights and 6-8 collector hashtags—NEVER write generic 1-line placeholders.",
              },
              {
                role: "user",
                content: `${promptText}\n\n${visionNotes ? `OBSERVED PRODUCT PHOTO DETAILS FROM VISION SCAN:\n${visionNotes}` : ""}`,
              },
            ],
            max_tokens: 3200,
            temperature: 0.7,
          });
          const rawCf = typeof cfResp?.response === "string" ? cfResp.response : JSON.stringify(cfResp?.response || {});
          const sIdx = rawCf.indexOf("{");
          const eIdx = rawCf.lastIndexOf("}");
          parsed = JSON.parse(sIdx !== -1 && eIdx !== -1 ? rawCf.slice(sIdx, eIdx + 1) : rawCf);
        } else {
          const t = await resp.text();
          return jsonResp({ success: false, error: `Gemini ${resp.status}: ${t.slice(0, 200)}` }, 500);
        }

        if (parsed.ebayTitle && parsed.ebayTitle.length > 80) {
          parsed.ebayTitle = parsed.ebayTitle.slice(0, 80).trim();
        }
        return jsonResp({ success: true, engine: engineUsed, photosAnalyzed: visionParts.length, ...parsed });
      } catch (err) {
        return jsonResp({ success: false, error: err.message }, 500);
      }
    }

    async function callGeminiImage(prompt, referenceImages = [], aspectRatio = null) {
      const parts = [{ text: prompt }];
      for (const imgData of referenceImages) {
        if (typeof imgData === "string" && imgData.startsWith("data:image/")) {
          const match = imgData.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
          if (match) parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
        }
      }
      const generationConfig = { responseModalities: ["TEXT", "IMAGE"] };
      if (aspectRatio && typeof aspectRatio === "string") generationConfig.imageConfig = { aspectRatio };

      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ parts }], generationConfig }),
        }
      );
      if (!resp.ok) {
        const errText = await resp.text();
        return { ok: false, status: resp.status, error: `Gemini API ${resp.status}: ${errText.slice(0, 300)}` };
      }
      const data = await resp.json();
      for (const cand of data.candidates || []) {
        for (const p of cand.content?.parts || []) {
          if (p.inlineData?.data) {
            const mime = p.inlineData.mimeType || "image/png";
            return { ok: true, image: `data:${mime};base64,${p.inlineData.data}` };
          }
        }
      }
      return { ok: false, status: 500, error: "Gemini returned no image payload." };
    }

    // 9. GENERATE 8 CUSTOM CONCEPTS
    if (url.pathname === "/api/generate-concepts" && request.method === "POST") {
      try {
        const body = await request.json();
        const casting = body.casting || "Hot Wheels Custom";
        const paint = body.paint || "Gloss White";
        const notes = body.notes || "Real Riders";

        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{
                parts: [{
                  text: `You are the lead custom 1:64 Hot Wheels diecast UV-printer livery designer for Neon Llama Garage.
Generate 8 wildly creative, distinct, collector-grade custom DECAL / TAMPO livery concepts for a 1:64 scale "${casting}" with "${paint}" base paint and "${notes}".
CRITICAL MANUFACTURING RULE: These graphics will be printed on a flatbed UV printer ONLY onto the FLAT side panels and FLAT roof panel. NEVER design a 100% full-car wrap or all-over background cover. Every single concept MUST be a crisp, self-contained flat-panel graphic/tampo design that lets the "${paint}" base paint show cleanly around the front nose, pillars, and edges.
Return ONLY a valid JSON array of exactly 8 objects with keys: "title", "badge", "desc", "primary", "accent", "style".`
                }]
              }],
              generationConfig: { responseMimeType: "application/json" },
            }),
          }
        );

        if (resp.ok) {
          const gData = await resp.json();
          const rawText = gData.candidates?.[0]?.content?.parts?.[0]?.text || "";
          const cleaned = rawText.replace(/```json/gi, "").replace(/```/gi, "").trim();
          const startIdx = cleaned.indexOf("[");
          const endIdx = cleaned.lastIndexOf("]");
          if (startIdx !== -1 && endIdx !== -1) {
            const parsed = JSON.parse(cleaned.slice(startIdx, endIdx + 1));
            if (Array.isArray(parsed) && parsed.length >= 8) return jsonResp(parsed.slice(0, 8));
          }
        }
        return jsonResp({ error: "Failed to parse 8 concepts" }, 500);
      } catch (err) {
        return jsonResp({ error: err.message }, 500);
      }
    }

    // 10. GENERATE IMAGE VIA GEMINI 3.1 FLASH IMAGE
    if (url.pathname === "/api/generate-image" && request.method === "POST") {
      try {
        const body = await request.json();
        const prompt = body.prompt;
        const referenceImages = Array.isArray(body.referenceImages) ? body.referenceImages : [];
        const aspectRatio = typeof body.aspectRatio === "string" ? body.aspectRatio : null;
        if (!prompt) return jsonResp({ error: "Missing prompt" }, 400);

        const result = await callGeminiImage(prompt, referenceImages, aspectRatio);
        if (!result.ok) return jsonResp({ error: result.error }, result.status || 500);
        return jsonResp({ success: true, engine: "gemini-3.1-flash-image", image: result.image });
      } catch (err) {
        return jsonResp({ error: err.message || "Gemini image generation failed" }, 500);
      }
    }

    return jsonResp({ error: "Endpoint not found" }, 404);
  },
};

// =============================================================================
// HELPER: CREATE HARD-CAPPED STRIPE PAYMENT LINK
// =============================================================================
async function createHardCappedStripePaymentLink(stripeKey, { batchId, title, priceUsd, maxUnits, heroImg }) {
  const formEncode = (obj) =>
    Object.entries(obj)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");

  const headers = {
    Authorization: `Bearer ${stripeKey}`,
    "Content-Type": "application/x-www-form-urlencoded",
  };

  const prodBody = { name: title, "metadata[batchId]": batchId };
  if (heroImg && heroImg.startsWith("https://")) prodBody["images[0]"] = heroImg;

  const prodResp = await fetch("https://api.stripe.com/v1/products", {
    method: "POST",
    headers,
    body: formEncode(prodBody),
  });
  const prod = await prodResp.json();
  if (!prodResp.ok) throw new Error(`Stripe Product Error: ${prod.error?.message || prodResp.status}`);

  const priceResp = await fetch("https://api.stripe.com/v1/prices", {
    method: "POST",
    headers,
    body: formEncode({ product: prod.id, unit_amount: Math.round(priceUsd * 100), currency: "usd" }),
  });
  const price = await priceResp.json();
  if (!priceResp.ok) throw new Error(`Stripe Price Error: ${price.error?.message || priceResp.status}`);

  const linkResp = await fetch("https://api.stripe.com/v1/payment_links", {
    method: "POST",
    headers,
    body: formEncode({
      "line_items[0][price]": price.id,
      "line_items[0][quantity]": 1,
      "restrictions[completed_sessions][limit]": maxUnits,
      "shipping_address_collection[allowed_countries][0]": "US",
      "metadata[batchId]": batchId,
      "after_completion[type]": "redirect",
      "after_completion[redirect][url]": "https://neonllamagarage.com/?purchased=" + encodeURIComponent(batchId),
    }),
  });
  const link = await linkResp.json();
  if (!linkResp.ok) throw new Error(`Stripe PaymentLink Error: ${link.error?.message || linkResp.status}`);
  return link.url;
}

// =============================================================================
// HELPER: ENFORCE EXACT REMAINING-STOCK HARD CAP ON STRIPE PAYMENT LINKS
// =============================================================================
async function syncStripeCapForBatch(stripeKey, batch, prefetchedLinks = null) {
  if (!stripeKey || !batch?.stripeLink) return;
  try {
    const cleanTarget = batch.stripeLink.split("?")[0];
    let links = prefetchedLinks;
    if (!links) {
      const listResp = await fetch("https://api.stripe.com/v1/payment_links?active=true&limit=100", {
        headers: { Authorization: `Bearer ${stripeKey}` },
      });
      if (!listResp.ok) return;
      const listData = await listResp.json();
      links = listData.data || [];
    }

    const match = links.find(
      (pl) =>
        pl.metadata?.batchId === batch.id ||
        (pl.url && pl.url.split("?")[0] === cleanTarget)
    );
    if (!match?.id) return;

    const remaining = Math.max(0, parseInt(batch.totalStock ?? 0, 10) || 0);
    if (remaining <= 0 || batch.section === "vault" || batch.status === "Sold") {
      await fetch(`https://api.stripe.com/v1/payment_links/${match.id}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${stripeKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "active=false",
      });
      return;
    }

    // Count already-completed checkout sessions on this Payment Link so total limit = completed + remaining!
    let completedCount = 0;
    const sessResp = await fetch(
      `https://api.stripe.com/v1/checkout/sessions?payment_link=${encodeURIComponent(match.id)}&status=complete&limit=100`,
      { headers: { Authorization: `Bearer ${stripeKey}` } }
    );
    if (sessResp.ok) {
      const sessData = await sessResp.json();
      completedCount = Array.isArray(sessData.data) ? sessData.data.length : 0;
    }

    const newLimit = Math.max(1, completedCount + remaining);
    const params = new URLSearchParams({
      "restrictions[completed_sessions][limit]": String(newLimit),
      "metadata[batchId]": String(batch.id),
    });

    await fetch(`https://api.stripe.com/v1/payment_links/${match.id}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });
  } catch (_) {}
}

async function syncAllActiveStripeCaps(stripeKey, batches) {
  if (!stripeKey || !Array.isArray(batches)) return;
  try {
    const listResp = await fetch("https://api.stripe.com/v1/payment_links?active=true&limit=100", {
      headers: { Authorization: `Bearer ${stripeKey}` },
    });
    if (!listResp.ok) return;
    const listData = await listResp.json();
    const links = listData.data || [];
    for (const b of batches) {
      if (b.stripeLink && (b.section === "active" || b.section === "vault")) {
        await syncStripeCapForBatch(stripeKey, b, links);
      }
    }
  } catch (_) {}
}

// =============================================================================
// HELPER: VISION 2.0 SOLD-OUT SOCIAL CELEBRATION BLAST (LEGACY + V2 MAKE KEYS)
// =============================================================================
async function fireSoldOutSocialBlast(env, soldBatch) {
  if (!env.MAKE_WEBHOOK_URL || !soldBatch) return;
  const soldOutText = `🏛️ OFFICIALLY SOLD OUT! Every single 1-of-${soldBatch.plannedTotal || 10} "${soldBatch.theme}" ${soldBatch.model} has been claimed and locked in The Vault forever. Huge thank you to our collectors—make sure you're on the VIP list at neonllamagarage.com so you don't miss Friday's drop! 🦙🔥 #neonllamagarage #soldout #hotwheelscustom`;
  const xText = soldOutText.slice(0, 275);
  const heroMedia = soldBatch.heroImg || soldBatch.hero || "";
  try {
    await fetch(env.MAKE_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: `EVT-${soldBatch.id}-SOLDOUT-${Date.now()}`,
        batchId: soldBatch.id,
        theme: soldBatch.theme,
        model: soldBatch.model,
        phase: "SOLD_OUT",
        postType: 5,
        mediaType: "image",
        mediaUrl: heroMedia,
        carouselStack: Array.isArray(soldBatch.images) ? soldBatch.images.slice(0, 6) : [],
        flashbackUrl: "",
        storeUrl: "https://neonllamagarage.com",
        storeLink: "https://neonllamagarage.com",
        igCopy: soldOutText,
        fbCopy: soldOutText,
        xCopy: xText,
        ttCopy: soldOutText,
        ytTitle: `SOLD OUT: "${soldBatch.theme}" ${soldBatch.model} Custom 1/64 #Shorts`.slice(0, 70),
        ytDesc: soldOutText,
        pinTitle: `SOLD OUT — Neon Llama Garage "${soldBatch.theme}" ${soldBatch.model}`,
        pinDesc: soldOutText,
        copy: { ig: soldOutText, fb: soldOutText, x: xText, tt: soldOutText },
      }),
    });
  } catch (_) {}
}

// =============================================================================
// HELPER: 15-MIN EBAY ORDER POLL + "SCARCITY DRIP" 1-BY-1 REPLENISHMENT
// =============================================================================
async function syncActiveEbayOrders(env, batches, now) {
  const ebay = await getEbayStatus(env);
  if (!ebay.oauthReady) return { ebaySalesProcessed: 0, batchesChanged: false };

  const [cardDesignsRaw, donorRunsRaw, queueRaw] = await Promise.all([
    env.NLG_DB.get("card_designs_v1", "json"),
    env.NLG_DB.get("donor_car_runs_v1", "json"),
    env.NLG_DB.get("nlg_fulfillment_queue_v1", "json"),
  ]);
  const cardDesigns = Array.isArray(cardDesignsRaw) ? cardDesignsRaw : [];
  const donorRuns = Array.isArray(donorRunsRaw) ? donorRunsRaw : [];
  const fulfillmentQueue = Array.isArray(queueRaw) ? queueRaw : [];

  const hasAnyEbayHistory =
    batches.some((b) => Boolean(b.ebayItemId || b.cardOnlyEbayItemId)) ||
    cardDesigns.some((d) => Boolean(d.card_only_ebay_item_id)) ||
    donorRuns.some((r) => Boolean(r.with_car_ebay_item_id));
  if (!hasAnyEbayHistory) return { ebaySalesProcessed: 0, batchesChanged: false };

  let sales = [];
  try {
    sales = await fetchRecentEbaySales(env, 48);
  } catch (err) {
    await sendTelegramAlert(env, `⚠️ *EBAY SYNC CHECK WARNING*\n${err.message}`);
    return { ebaySalesProcessed: 0, batchesChanged: false };
  }
  if (sales.length === 0) return { ebaySalesProcessed: 0, batchesChanged: false };

  const processedList = (await env.NLG_DB.get("ebay_processed_orders_v1", "json")) || [];
  const processedSet = new Set(processedList);
  let batchesChanged = false;
  let cardStudioChanged = false;
  let processedOrdersChanged = false;
  let ebaySalesProcessed = 0;

  for (const sale of sales) {
    if (processedSet.has(sale.orderLineItemId)) continue;

    const skuUpper = String(sale.sku || "").toUpperCase();
    // -------------------------------------------------------------------------
    // TRACK A: Evergreen Card-Only Order (NLG-CARD-{DESIGN_ID}-STD/PRM)
    // -------------------------------------------------------------------------
    if (skuUpper.startsWith("NLG-CARD-")) {
      const size = skuUpper.endsWith("-PRM") ? "PRM" : "STD";
      const design =
        cardDesigns.find((d) => skuUpper.includes(normalizeSkuToken(d.design_id))) ||
        cardDesigns.find((d) => sale.itemId && String(d.card_only_ebay_item_id) === String(sale.itemId));
      if (design) {
        processedSet.add(sale.orderLineItemId);
        processedOrdersChanged = true;
        ebaySalesProcessed++;
        cardStudioChanged = true;

        fulfillmentQueue.unshift({
          id: sale.orderLineItemId,
          type: "ENVELOPE_CARD",
          sku: sale.sku,
          design_id: design.design_id,
          car_name: design.car_name,
          size,
          qty: sale.qtyPurchased,
          shipMethod: "6x9 Kraft Envelope + Stiffener (eBay Standard Envelope)",
          buyer: sale.buyerUserId,
          shipTo: sale.shipTo,
          paid: sale.amountPaid,
          status: "PENDING",
          createdAt: new Date(now).toISOString(),
        });

        // Keep Evergreen Card-Only inventory replenished to 10 when < 3
        const estRemaining = Math.max(0, (parseInt(design[`qty_${size.toLowerCase()}`] ?? 10, 10) || 10) - sale.qtyPurchased);
        if (estRemaining < 3 && design.card_only_ebay_item_id) {
          await reviseEbayVariationQuantity(env, design.card_only_ebay_item_id, sale.sku, 10).catch(() => {});
          design[`qty_${size.toLowerCase()}`] = 10;
        } else {
          design[`qty_${size.toLowerCase()}`] = estRemaining;
        }
        await sendTelegramAlert(
          env,
          `✉️ *CARD-ONLY ORDER (ESE)* — \`${sale.sku}\`\n*${design.car_name}* (${size})\n• Buyer: ${sale.buyerUserId} (${sale.shipTo || "US"})\n• Ship: 6x9 Kraft Envelope + Stiffener`
        );
        continue;
      }
    }

    // -------------------------------------------------------------------------
    // TRACK B: Limited Donor Car Order (NLG-CAR-{RUN_ID}-STD/PRM)
    // -------------------------------------------------------------------------
    if (skuUpper.startsWith("NLG-CAR-")) {
      const size = skuUpper.endsWith("-PRM") ? "PRM" : "STD";
      const run =
        donorRuns.find((r) => skuUpper.includes(normalizeSkuToken(r.run_id))) ||
        donorRuns.find((r) => sale.itemId && String(r.with_car_ebay_item_id) === String(sale.itemId));
      if (run) {
        processedSet.add(sale.orderLineItemId);
        processedOrdersChanged = true;
        ebaySalesProcessed++;
        cardStudioChanged = true;

        const prevQty = Math.max(0, parseInt(run.qty_on_hand ?? 1, 10) || 1);
        const remainingQty = Math.max(0, prevQty - sale.qtyPurchased);
        run.qty_on_hand = remainingQty;

        fulfillmentQueue.unshift({
          id: sale.orderLineItemId,
          type: "BOXED_CAR",
          sku: sale.sku,
          run_id: run.run_id,
          design_id: run.design_id,
          source_set_name: run.source_set_name,
          size,
          qty: sale.qtyPurchased,
          shipMethod: "7x5x2 Box + $1 Clamshell Protector (Ground Advantage)",
          buyer: sale.buyerUserId,
          shipTo: sale.shipTo,
          paid: sale.amountPaid,
          status: "PENDING",
          createdAt: new Date(now).toISOString(),
        });

        if (remainingQty <= 0) {
          run.listing_state = "ENDED_SOLD_OUT";
          if (run.with_car_ebay_item_id) {
            await endEbayListing(env, run.with_car_ebay_item_id, "NotAvailable").catch(() => {});
          }
          await sendTelegramAlert(
            env,
            `📦 *DONOR CAR SOLD OUT & AUTO-ENDED!* — \`${sale.sku}\`\n• Run: *${run.run_id}* (Remaining: *0*)\n• Ship: 7x5x2 Box + $1 Clamshell Protector\n🛑 *eBay EndItem called automatically.*`
          );
        } else {
          await sendTelegramAlert(
            env,
            `📦 *DONOR CAR ORDER* — \`${sale.sku}\`\n• Run: *${run.run_id}* (Remaining: *${remainingQty}*)\n• Ship: 7x5x2 Box + $1 Clamshell Protector`
          );
        }
        continue;
      }
    }

    const batch = batches.find(
      (b) =>
        (sale.itemId && b.cardOnlyEbayItemId && String(b.cardOnlyEbayItemId) === String(sale.itemId)) ||
        (sale.itemId && b.ebayItemId && String(b.ebayItemId) === String(sale.itemId)) ||
        (sale.sku && (b.id === sale.sku || sale.sku === `${b.id}-CARD`))
    );
    if (!batch) continue;

    processedSet.add(sale.orderLineItemId);
    processedOrdersChanged = true;
    ebaySalesProcessed++;
    batchesChanged = true;

    // Package-Only Card-Only Sale (evergreen Qty 3 reset with relist fallback & alerts)
    const isPackageCardSale =
      isPackageBatch(batch) &&
      Boolean(batch.cardOnlyEbayItemId) &&
      ((sale.itemId && String(sale.itemId) === String(batch.cardOnlyEbayItemId)) ||
        (sale.sku && sale.sku === `${batch.id}-CARD`));
    if (isPackageCardSale) {
      batch.unitProgress = batch.unitProgress || {};
      batch.unitProgress.cardsSold = (parseInt(batch.unitProgress.cardsSold ?? 0, 10) || 0) + sale.qtyPurchased;
      const refill = await ensurePackageCardListingQty(env, batch, 3);
      if (refill.ok) {
        batch.cardOnlyEbayItemId = refill.itemId;
        batch.unitProgress.cardsListed = 3;
        batch.unitProgress.cardsLastRefilledAt = new Date(now).toISOString();
        const modeLabel = refill.action === "relisted" ? `Relisted fresh Qty 3 (${refill.previousItemId} → ${refill.itemId})` : "Refilled live listing to Qty 3";
        await sendTelegramAlert(
          env,
          `🃏 *CARD-ONLY SALE & REFILL!* (${batch.id})\n*${batch.theme || ""} — ${batch.model || ""}*\n• Buyer: ${sale.buyerUserId} (${sale.shipTo || "US"})\n• Paid: $${sale.amountPaid || batch.cardOnlyPrice || "14.99"} (Qty: ${sale.qtyPurchased})\n• 🔄 ${modeLabel}\n• https://www.ebay.com/itm/${refill.itemId}`
        );
      } else {
        batch.unitProgress.cardsListed = 0;
        await sendTelegramAlert(
          env,
          `⚠️ *CARD-ONLY REFILL FAILED!* (${batch.id})\n*${batch.theme || ""} — ${batch.model || ""}*\n• ItemID: \`${batch.cardOnlyEbayItemId}\`\n• Error: ${refill.error}\n• Will retry on next 15-min Chronos check.`
        );
      }
      continue;
    }

    // Package-Only Packaged Car Sale (decrement fleetPackaged & packagedListed, end & strip cross-link if 0)
    if (batch.buildMode === "package" && batch.ebayItemId && String(sale.itemId) === String(batch.ebayItemId)) {
      batch.unitProgress = batch.unitProgress || {};
      const remPkg = Math.max(0, (parseInt(batch.unitProgress.fleetPackaged ?? 0, 10) || 0) - sale.qtyPurchased);
      batch.unitProgress.fleetPackaged = remPkg;
      batch.unitProgress.packagedSold = (parseInt(batch.unitProgress.packagedSold ?? 0, 10) || 0) + sale.qtyPurchased;
      batch.unitProgress.packagedListed = Math.min(3, remPkg);
      if (remPkg <= 0) {
        await endEbayListing(env, batch.ebayItemId, "NotAvailable").catch(() => {});
        batch.ebayItemId = "";
        if (batch.cardOnlyEbayItemId) {
          const strippedDesc = buildCardDescriptionWithCarLink(batch.storyHtml || "", null);
          await callEbayTradingApi(env, "ReviseFixedPriceItem", `<Item><ItemID>${xmlEscape(batch.cardOnlyEbayItemId)}</ItemID><Description><![CDATA[${strippedDesc}]]></Description></Item>`).catch(() => {});
        }
      }
      continue;
    }

    const prevStock = Math.max(0, parseInt(batch.totalStock ?? 1, 10) || 1);
    const remaining = Math.max(0, prevStock - sale.qtyPurchased);
    const isSoldOut = remaining <= 0;

    batch.totalStock = remaining;
    batch.ebaySoldTotal = (parseInt(batch.ebaySoldTotal ?? 0, 10) || 0) + sale.qtyPurchased;
    batch.qty = isSoldOut ? "0 Available (Vaulted)" : `${remaining} In Stock`;

    if (isSoldOut) {
      batch.section = "vault";
      batch.status = "Sold";
      batch.soldOutAt = new Date(now).toISOString();
      batch.ebayStatus = "ENDED_SOLDOUT";

      await syncStripeCapForBatch(env.STRIPE_SECRET_KEY, batch);
      await endEbayListing(env, batch.ebayItemId, "NotAvailable").catch(() => {});
      await fireSoldOutSocialBlast(env, batch);

      await sendTelegramAlert(
        env,
        `💰 *EBAY SALE — FINAL UNIT SOLD OUT!* (${batch.id})\n*${batch.theme} — ${batch.model}*\n• Buyer: ${sale.buyerUserId} (${sale.shipTo || "US"})\n• Paid: $${sale.amountPaid || batch.ebayPrice || "59.99"}\n• Remaining Stock: *0*\n🏛️ *Auto-vaulted on NLG.com & Stripe link deactivated!*`
      );
    } else {
      // Immediately lower Stripe's hard session cap to match the new lower physical count!
      await syncStripeCapForBatch(env.STRIPE_SECRET_KEY, batch);

      const windowOpen = !batch.ebayWindowEndsAt || now < new Date(batch.ebayWindowEndsAt).getTime();
      let dripNote = "• 18-day eBay window elapsed — keeping remaining stock on NLG.com only.";

      if (windowOpen) {
        try {
          await reviseEbayQuantity(env, batch.ebayItemId, 1);
          batch.ebayStatus = "ACTIVE";
          dripNote = `• 🔄 *Scarcity Drip:* Restocked 1 unit on eBay (${batch.ebayUrl})`;
        } catch (_) {
          // Single-qty listing auto-closed when purchased -> launch fresh 1-qty listing seamlessly!
          try {
            const relisted = await createOrVerifyEbayListing(env, batch, { dryRun: false });
            batch.ebayItemId = relisted.itemId;
            batch.ebayUrl = relisted.ebayUrl;
            batch.ebayStatus = "ACTIVE";
            dripNote = `• 🔄 *Scarcity Drip:* Relisted fresh 1-qty unit on eBay (${relisted.ebayUrl})`;
          } catch (relistErr) {
            batch.ebayStatus = "DRIP_ERROR";
            dripNote = `• ⚠️ *Drip Restock Failed:* ${relistErr.message}`;
          }
        }
      } else {
        batch.ebayStatus = "ENDED_WINDOW";
      }

      await sendTelegramAlert(
        env,
        `💰 *EBAY SALE CONFIRMED!* (${batch.id})\n*${batch.theme} — ${batch.model}*\n• Buyer: ${sale.buyerUserId} (${sale.shipTo || "US"})\n• Paid: $${sale.amountPaid || batch.ebayPrice || "59.99"} (Qty: ${sale.qtyPurchased})\n• Remaining Stock: *${remaining}* (Stripe cap synced)\n${dripNote}`
      );
    }
  }

  if (cardStudioChanged) {
    await Promise.all([
      env.NLG_DB.put("card_designs_v1", JSON.stringify(cardDesigns)),
      env.NLG_DB.put("donor_car_runs_v1", JSON.stringify(donorRuns)),
      env.NLG_DB.put("nlg_fulfillment_queue_v1", JSON.stringify(fulfillmentQueue.slice(0, 500))),
    ]);
  }

  if (processedOrdersChanged) {
    const trimmed = Array.from(processedSet).slice(-500);
    await env.NLG_DB.put("ebay_processed_orders_v1", JSON.stringify(trimmed));
  }

  return { ebaySalesProcessed, batchesChanged };
}

// =============================================================================
// HELPER: PROCESS CHRONOS QUEUE + VISION 2.0 WEEKLY RELAUNCH & THROWBACK SWEEP
// =============================================================================
async function processChronosQueue(env, { force = false } = {}) {
  if (!env.NLG_DB) return { processed: 0 };
  const now = Date.now();

  // Throttle check so opportunistic HTTP pulses don't hammer KV more than once per 5 min
  if (!force) {
    const lastPulse = parseInt((await env.NLG_DB.get("chronos_last_pulse")) || "0", 10);
    if (now - lastPulse < 5 * 60 * 1000) return { processed: 0, skippedThrottle: true };
  }
  await env.NLG_DB.put("chronos_last_pulse", String(now));

  const batches = (await env.NLG_DB.get("batches_v1", "json")) || [];
  let schedule = (await env.NLG_DB.get("schedule_v1", "json")) || [];
  let batchesChanged = false;
  let scheduleChanged = false;

  // ---------------------------------------------------------------------------
  // 0A. WRONG-ACCOUNT SILO GUARD (AUTO-UNWINDS PIKES1313 IF EVER CONNECTED)
  // ---------------------------------------------------------------------------
  const storedOauth = await env.NLG_DB.get("ebay_oauth_v1", "json");
  if (storedOauth?.refresh_token && (!storedOauth.username || storedOauth.username.toLowerCase() === "pikes1313")) {
    try {
      const tok = await getValidEbayAccessToken(env);
      const actualUser = await fetchTokenEbayUsername(tok);
      if (actualUser && actualUser.toLowerCase() === "pikes1313") {
        const endedIds = [];
        for (const b of batches) {
          if (b.ebayItemId) {
            await endEbayListing(env, b.ebayItemId, "NotAvailable").catch(() => {});
            endedIds.push(`${b.id}:${b.ebayItemId}`);
            delete b.ebayItemId;
            delete b.ebayUrl;
            delete b.ebayStatus;
            delete b.ebayPrice;
            delete b.ebayListedAt;
            delete b.ebayWindowEndsAt;
            delete b.ebayLastAttemptAt;
            delete b.ebayLastError;
          }
        }
        const cleanedSched = schedule.filter((ev) => !(ev.phase === "ARCHIVE_SWEEP" && ev.status === "PENDING"));
        await env.NLG_DB.put("batches_v1", JSON.stringify(batches));
        await env.NLG_DB.put("schedule_v1", JSON.stringify(cleanedSched));
        await env.NLG_DB.delete("ebay_oauth_v1");
        await env.NLG_DB.delete("ebay_access_token_v1");
        await sendTelegramAlert(
          env,
          `🛡️ *EBAY SILO GUARD*\nEnded ${endedIds.length} listing(s) on \`pikes1313\` (${endedIds.join(", ")}) and disconnected \`pikes1313\` so you can sign in with *NeonLlamaGarage*!`
        );
        return { processed: 0, cleanedWrongEbayAccount: actualUser, endedIds };
      } else if (actualUser) {
        storedOauth.username = actualUser;
        await env.NLG_DB.put("ebay_oauth_v1", JSON.stringify(storedOauth));
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // 0. SYNC ACTIVE EBAY SALES & SCARCITY-DRIP 1-BY-1 RESTOCK
  // ---------------------------------------------------------------------------
  const ebaySync = await syncActiveEbayOrders(env, batches, now);
  if (ebaySync.batchesChanged) batchesChanged = true;

  // ---------------------------------------------------------------------------
  // 0A-CARDS. SELF-HEALING CUSTOM PACKAGE CARD-ONLY QTY=3 RECONCILE
  //           Strictly Card-Only (cardOnlyEbayItemId) — never touches cars!
  // ---------------------------------------------------------------------------
  const cardReconcile = await reconcilePackageCardOnlyListings(env, batches, now, { force });
  if (cardReconcile.batchesChanged) batchesChanged = true;

  // ---------------------------------------------------------------------------
  // 0B. SELF-HEALING +72h EBAY AUTO-LIST (CATCHES D-001, D-002, B-010 + FUTURE)
  //     Any active in-stock batch >=72h past launchDate that hasn't had its
  //     initial eBay run (!ebayStatus && !ebayItemId) auto-lists automatically!
  // ---------------------------------------------------------------------------
  const ebayReadyCheck = await getEbayStatus(env);
  if (ebayReadyCheck.oauthReady) {
    for (const b of batches) {
      const stock = parseInt(b.totalStock ?? 0, 10) || 0;
      const launchMs = new Date(b.launchDate || 0).getTime();
      const lastTryMs = new Date(b.ebayLastAttemptAt || 0).getTime();
      const hasPendingMkt = schedule.some(
        (ev) => ev.batchId === b.id && ev.phase === "MARKETPLACE_SYNC" && ev.status === "PENDING"
      );

      if (
        b.section === "active" &&
        stock > 0 &&
        !b.ebayStatus &&
        !b.ebayItemId &&
        !hasPendingMkt &&
        launchMs > 0 &&
        now - launchMs >= 72 * 3600 * 1000 &&
        (force || now - lastTryMs >= 6 * 3600 * 1000)
      ) {
        b.ebayLastAttemptAt = new Date(now).toISOString();
        batchesChanged = true;
        try {
          const listed = await createOrVerifyEbayListing(env, b, { dryRun: false });
          const sweepIso = new Date(now + 18 * 24 * 3600 * 1000).toISOString();
          b.ebayItemId = listed.itemId;
          b.ebayUrl = listed.ebayUrl;
          b.ebayStatus = "ACTIVE";
          b.ebayPrice = listed.price;
          b.ebayListedAt = new Date(now).toISOString();
          b.ebayWindowEndsAt = sweepIso;
          delete b.ebayLastError;

          const hasSweep = schedule.some(
            (ev) => ev.batchId === b.id && ev.phase === "ARCHIVE_SWEEP" && ev.status === "PENDING"
          );
          if (!hasSweep) {
            schedule.push({
              id: `EVT-${b.id}-ARCHIVE-${now}`,
              batchId: b.id,
              theme: b.theme,
              model: b.model,
              phase: "ARCHIVE_SWEEP",
              scheduledAt: sweepIso,
              status: "PENDING",
            });
            scheduleChanged = true;
          }

          await sendTelegramAlert(
            env,
            `🏷️ *AUTO-LISTED ON EBAY (+72h SCARCITY DRIP)*\n*${b.id}: ${b.theme} (${b.model})*\n• Listed: *1 unit* @ *$${listed.price}* (Free Shipping from 76052)\n• Reserve Stock: *${stock} total*\n• Live URL: ${listed.ebayUrl}`
          );
        } catch (err) {
          b.ebayLastError = err.message;
          await sendTelegramAlert(
            env,
            `🚨 *EBAY AUTO-LIST ERROR* (${b.id}: ${b.theme})\n• ${err.message}`
          );
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // A. VISION 2.0 WEEKLY SWEEP (4-Month Unsold Relaunch + 6-Month Vault Throwback)
  //    Rules from Vision2.0 sheet:
  //    • New launches ALWAYS take priority
  //    • Max 2 events/week, max 1 relaunch/week (Friday or Monday 7PM)
  //    • 4-month (120d) threshold if totalStock > 0 -> Mini-Relaunch (Reveal -24h, Go Live, +48h eBay, +18d End eBay)
  //    • 6-month (180d) threshold if totalStock == 0 -> "Remember When" Vault Flashback
  // ---------------------------------------------------------------------------
  const lastSweep = parseInt((await env.NLG_DB.get("vision_last_sweep")) || "0", 10);
  if (now - lastSweep > 24 * 3600 * 1000) {
    await env.NLG_DB.put("vision_last_sweep", String(now));
    const twoWeeksAhead = now + 14 * 24 * 3600 * 1000;
    const upcomingCount = schedule.filter((e) => e.status === "PENDING" && new Date(e.scheduledAt).getTime() <= twoWeeksAhead).length;

    if (upcomingCount < 4) {
      // 1. Check 4-Month Unsold Relaunch Candidates (on hand > 0)
      const relaunchCandidates = batches.filter((b) => {
        if (b.section !== "active" || (parseInt(b.totalStock ?? 0, 10) || 0) <= 0) return false;
        const refMs = new Date(b.lastPromoAt || b.launchDate || 0).getTime();
        return refMs > 0 && now - refMs >= 120 * 24 * 3600 * 1000;
      });

      if (relaunchCandidates.length > 0) {
        const pick = relaunchCandidates[Math.floor(Math.random() * relaunchCandidates.length)];
        const relaunchDate = nextWeekdayAt19(now + 48 * 3600 * 1000, [1, 5]); // Monday or Friday 7PM
        const relaunchMs = relaunchDate.getTime();
        const relaunchIso = relaunchDate.toISOString();
        pick.lastPromoAt = relaunchIso;
        batchesChanged = true;

        const copyText = `🔥 VAULT ENCORE! Only ${pick.totalStock} numbered units of our "${pick.theme}" ${pick.model} custom 1/64 remain in stock at neonllamagarage.com! Real Riders + custom collector card—once these last ${pick.totalStock} are gone, the mold closes forever. 🦙⚡`;
        schedule.push(
          {
            id: `EVT-${pick.id}-RELAUNCH-REV-${now}`,
            batchId: pick.id,
            theme: pick.theme,
            model: pick.model,
            phase: "REVEAL",
            scheduledAt: new Date(relaunchMs - 24 * 3600 * 1000).toISOString(),
            status: "PENDING",
            mediaUrl: pick.heroImg || pick.hero || "",
            copy: { ig: copyText, fb: copyText, x: copyText.slice(0, 275), tt: copyText },
          },
          {
            id: `EVT-${pick.id}-RELAUNCH-LIVE-${now + 1}`,
            batchId: pick.id,
            theme: pick.theme,
            model: pick.model,
            phase: "OMNI_LAUNCH",
            scheduledAt: relaunchIso,
            status: "PENDING",
            mediaUrl: pick.heroImg || pick.hero || "",
            stripeLink: pick.stripeLink || "",
            copy: { ig: copyText, fb: copyText, x: copyText.slice(0, 275), tt: copyText },
          },
          {
            id: `EVT-${pick.id}-RELAUNCH-MKT-${now + 2}`,
            batchId: pick.id,
            theme: pick.theme,
            model: pick.model,
            phase: "MARKETPLACE_SYNC",
            scheduledAt: new Date(relaunchMs + 48 * 3600 * 1000).toISOString(),
            status: "PENDING",
          },
          {
            id: `EVT-${pick.id}-RELAUNCH-ARCH-${now + 3}`,
            batchId: pick.id,
            theme: pick.theme,
            model: pick.model,
            phase: "ARCHIVE_SWEEP",
            scheduledAt: new Date(relaunchMs + 18 * 24 * 3600 * 1000).toISOString(),
            status: "PENDING",
          }
        );
        scheduleChanged = true;
      }

      // 2. Check 6-Month Sold-Out "Remember When" Vault Flashback Candidates (on hand == 0)
      const throwbackCandidates = batches.filter((b) => {
        if (b.section !== "vault" && (parseInt(b.totalStock ?? 0, 10) || 0) > 0) return false;
        const refMs = new Date(b.lastThrowbackAt || b.soldOutAt || b.launchDate || 0).getTime();
        return refMs > 0 && now - refMs >= 180 * 24 * 3600 * 1000;
      });

      if (throwbackCandidates.length > 0) {
        const pick = throwbackCandidates[Math.floor(Math.random() * throwbackCandidates.length)];
        const tbDate = nextWeekdayAt19(now + 24 * 3600 * 1000, [3, 0]); // Wed or Sun 7PM
        pick.lastThrowbackAt = tbDate.toISOString();
        batchesChanged = true;

        const tbCopy = `🏛️ FROM THE NEON LLAMA VAULT: Remember when our sold-out "${pick.theme}" ${pick.model} dropped? Every unit went home to collectors, never to be remade. Drop a 🦙 in the comments if you're holding one—and join the VIP list at neonllamagarage.com for the next build!`;
        schedule.push({
          id: `EVT-${pick.id}-FLASHBACK-${now}`,
          batchId: pick.id,
          theme: pick.theme,
          model: pick.model,
          phase: "FLASHBACK",
          scheduledAt: tbDate.toISOString(),
          status: "PENDING",
          mediaUrl: pick.heroImg || pick.hero || "",
          copy: { ig: tbCopy, fb: tbCopy, x: tbCopy.slice(0, 275), tt: tbCopy },
        });
        scheduleChanged = true;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // B. EXECUTE ALL DUE CHRONOS EVENTS
  // ---------------------------------------------------------------------------
  const ebay = await getEbayStatus(env);
  let processed = 0;

  for (const ev of schedule) {
    if (ev.status !== "PENDING") continue;
    const dueMs = new Date(ev.scheduledAt).getTime();
    if (isNaN(dueMs) || dueMs > now) continue;

    scheduleChanged = true;
    const batch = batches.find((b) => b.id === ev.batchId);
    const currentStock = batch ? parseInt(batch.totalStock ?? 0, 10) || 0 : 0;

    try {
      // Defensively skip deprecated PROCESS phase events
      if (ev.phase === "PROCESS") {
        ev.status = "SKIPPED_DEPRECATED";
        ev.executedAt = new Date().toISOString();
        continue;
      }

      // Skip +72h eBay auto-listing if batch ALREADY sold out!
      if (ev.phase === "MARKETPLACE_SYNC" && currentStock <= 0) {
        ev.status = "SKIPPED_SOLDOUT";
        ev.executedAt = new Date().toISOString();
        continue;
      }

      if (
        ["TEASER", "PROCESS", "REVEAL", "OMNI_LAUNCH", "FLASHBACK"].includes(ev.phase) &&
        env.MAKE_WEBHOOK_URL
      ) {
        const postTypeMap = { TEASER: 1, PROCESS: 2, REVEAL: 3, OMNI_LAUNCH: 4, FLASHBACK: 6 };
        const cp = ev.copy || {};
        const targetStoreLink =
          ev.phase === "OMNI_LAUNCH" && ev.stripeLink
            ? ev.stripeLink
            : `https://neonllamagarage.com/#${ev.batchId}`;
        const makeResp = await fetch(env.MAKE_WEBHOOK_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            eventId: ev.id,
            batchId: ev.batchId,
            theme: ev.theme,
            model: ev.model,
            phase: ev.phase,
            postType: postTypeMap[ev.phase] || 4,
            mediaType: String(ev.mediaUrl || "").endsWith(".mp4") ? "video" : "image",
            mediaUrl: ev.mediaUrl || "",
            carouselStack: Array.isArray(batch?.images) ? batch.images.slice(0, 6) : [],
            flashbackUrl: ev.phase === "FLASHBACK" ? ev.mediaUrl || "" : "",
            stripeLink: ev.stripeLink || "",
            storeUrl: "https://neonllamagarage.com",
            storeLink: targetStoreLink,
            igCopy: cp.ig || "",
            fbCopy: cp.fb || "",
            xCopy: cp.x || "",
            ttCopy: cp.tt || "",
            ytTitle: cp.ytTitle || `${ev.theme} ${ev.model} Custom 1/64 #Shorts`.slice(0, 70),
            ytDesc: cp.ytDesc || cp.ig || "",
            pinTitle: cp.pinTitle || `Neon Llama Garage "${ev.theme}" ${ev.model} 1/64 Custom`,
            pinDesc: cp.pinDesc || cp.fb || cp.ig || "",
            copy: cp,
          }),
        });
        if (!makeResp.ok) throw new Error(`Make.com HTTP ${makeResp.status}`);
      } else if (ev.phase === "T-1h_VIP") {
        const crm = (await env.NLG_DB.get("crm_v1", "json")) || [];
        const emails = crm.map((x) => x.email).filter(Boolean);
        if (emails.length > 0) {
          await fetch(LEGACY_GAS_EMAIL_RELAY, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
              type: "vip_blast",
              template: "VIP_Early_Access",
              batchId: ev.batchId,
              title: ev.title || `${ev.theme} ${ev.model}`,
              link: ev.stripeLink || `https://neonllamagarage.com/#${ev.batchId}`,
              heroImg: ev.heroImg || batch?.hero || "",
              recipients: emails,
            }),
          }).catch(() => {});
        }
        await sendTelegramAlert(
          env,
          `👑 *T-1h VIP EARLY ACCESS WINDOW*\n*${ev.batchId}: ${ev.theme} (${ev.model})*\n• VIP List Emailed: ${emails.length} Collectors\n• Checkout: ${ev.stripeLink || "https://neonllamagarage.com"}`
        );
      } else if (ev.phase === "MARKETPLACE_SYNC") {
        if (!batch) throw new Error(`Batch ${ev.batchId} not found in batches_v1`);
        if (ebay.oauthReady) {
          if (batch.ebayStatus !== "ACTIVE" || !batch.ebayItemId) {
            const listed = await createOrVerifyEbayListing(env, batch, { dryRun: false });
            batch.ebayItemId = listed.itemId;
            batch.ebayUrl = listed.ebayUrl;
            batch.ebayStatus = "ACTIVE";
            batch.ebayPrice = listed.price;
            batch.ebayListedAt = new Date(now).toISOString();
            batch.ebayWindowEndsAt = new Date(now + 18 * 24 * 3600 * 1000).toISOString();
            batchesChanged = true;

            await sendTelegramAlert(
              env,
              `🏷️ *AUTO-LISTED ON EBAY (+72h SCARCITY DRIP)*\n*${batch.id}: ${batch.theme} (${batch.model})*\n• Listed: *1 unit* @ *$${listed.price}* (Free Shipping)\n• Reserve Stock: *${currentStock} total*\n• Live URL: ${listed.ebayUrl}`
            );
          }
        } else {
          throw new Error("eBay OAuth credentials not configured yet on Worker");
        }
      } else if (ev.phase === "ARCHIVE_SWEEP") {
        if (batch?.ebayItemId && ebay.oauthReady) {
          await endEbayListing(env, batch.ebayItemId, "NotAvailable");
          batch.ebayStatus = "ENDED_WINDOW";
          batchesChanged = true;
          await sendTelegramAlert(
            env,
            `🧹 *+18d EBAY WINDOW ENDED*\nEnded eBay listing \`${batch.ebayItemId}\` for *${batch.id}: ${batch.theme} (${batch.model})*.\n• *${currentStock} unit(s)* remain exclusively on NeonLlamaGarage.com!`
          );
        } else {
          await sendTelegramAlert(
            env,
            `🧹 *+18d ARCHIVE SWEEP*\n18-day window reached for *${ev.batchId}: ${ev.theme} (${ev.model})*.`
          );
        }
      }

      ev.status = "SUCCESS";
      ev.executedAt = new Date().toISOString();
      processed++;

      if (["TEASER", "PROCESS", "REVEAL", "OMNI_LAUNCH", "FLASHBACK"].includes(ev.phase)) {
        await sendTelegramAlert(
          env,
          `✅ *CHRONOS AUTO-POST FIRED*\n• Phase: *${ev.phase}*\n• Drop: *${ev.batchId} — ${ev.theme} (${ev.model})*`
        );
      }
    } catch (err) {
      ev.status = "FAILED";
      ev.error = err.message;
      await sendTelegramAlert(
        env,
        `🚨 *CHRONOS EVENT FAILED*\n• Phase: *${ev.phase}* (${ev.batchId})\n• Error: ${err.message}`
      );
    }
  }

  if (batchesChanged) await env.NLG_DB.put("batches_v1", JSON.stringify(batches));
  if (scheduleChanged) await env.NLG_DB.put("schedule_v1", JSON.stringify(schedule));
  return {
    processed,
    ebaySalesProcessed: ebaySync.ebaySalesProcessed,
    packageCardsReconciled: {
      checked: cardReconcile.checked,
      refilled: cardReconcile.refilled,
      errors: cardReconcile.errors,
      details: cardReconcile.details,
    },
  };
}

function nextWeekdayAt19(fromMs, allowedDays) {
  const d = new Date(fromMs);
  d.setHours(19, 0, 0, 0);
  while (!allowedDays.includes(d.getDay())) {
    d.setDate(d.getDate() + 1);
  }
  return d;
}

async function sendTelegramAlert(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: "Markdown" }),
    });
  } catch (_) {}
}

// =============================================================================
// NEON LLAMA GARAGE — EBAY AUTONOMOUS SCARCITY-DRIP ENGINE (TRADING + OAUTH API)
// =============================================================================
// Strategy:
//  • Pricing: $59.99 + Free USPS Ground Advantage Shipping (offsets ~13.25% fees)
//  • Scarcity Drip: Always list Quantity = 1 ("Last One / Only 1 Available")
//  • Replenishment: 15-min Chronos sync checks GetOrders; when 1 sells on eBay,
//    decrements NLG KV stock, updates/deactivates Stripe if 0, and drips 1 more
//    unit back onto eBay (while totalStock > 0 and inside 18-day window).
//  • Safety: Strips off-eBay URLs & lottery/raffle trigger words for 100% eBay
//    policy compliance, and enforces <= 80 char collector SEO titles.
// =============================================================================

const EBAY_OAUTH_TOKEN_URL = "https://api.ebay.com/identity/v1/oauth2/token";
const EBAY_OAUTH_AUTHORIZE_URL = "https://auth.ebay.com/oauth2/authorize";
const EBAY_TRADING_API_URL = "https://api.ebay.com/ws/api.dll";
const EBAY_COMPATIBILITY_LEVEL = "1225";
const EBAY_DIECAST_CATEGORY_ID = "180506"; // Toys & Hobbies > Diecast > Cars, Trucks & Vans > Contemporary
const DEFAULT_EBAY_PRICE_USD = 59.99;
const DEFAULT_EBAY_CLIENT_ID = "DerekPik-NeonLlam-PRD-30966c2d8-ee8ca90b";
const DEFAULT_EBAY_RUNAME = "Derek_Pike-DerekPik-NeonLl-mgnqyeah";

export const EBAY_SCOPES = [
  "https://api.ebay.com/oauth/api_scope",
  "https://api.ebay.com/oauth/api_scope/sell.inventory",
  "https://api.ebay.com/oauth/api_scope/sell.fulfillment",
  "https://api.ebay.com/oauth/api_scope/sell.account",
].join(" ");

// -----------------------------------------------------------------------------
// 1. OAUTH 2.0 CONFIG & ACCESS TOKEN MANAGEMENT
// -----------------------------------------------------------------------------
export async function getEbayStatus(env) {
  const clientId = env.EBAY_CLIENT_ID || DEFAULT_EBAY_CLIENT_ID;
  const clientConfigured = Boolean(clientId && env.EBAY_CLIENT_SECRET);
  let hasRefreshToken = Boolean(env.EBAY_REFRESH_TOKEN);
  let username = null;
  if (env.NLG_DB) {
    const stored = await env.NLG_DB.get("ebay_oauth_v1", "json");
    if (stored?.refresh_token) hasRefreshToken = true;
    if (stored?.username) username = stored.username;
  }
  return {
    clientConfigured,
    oauthReady: clientConfigured && hasRefreshToken,
    username,
    postalCodeConfigured: true,
  };
}

export function buildEbayConsentUrl(env, state = "nlg_ebay_setup") {
  const clientId = env.EBAY_CLIENT_ID || DEFAULT_EBAY_CLIENT_ID;
  const ruName = env.EBAY_RUNAME || DEFAULT_EBAY_RUNAME;
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: ruName,
    scope: EBAY_SCOPES,
    state,
    prompt: "login",
  });
  return `${EBAY_OAUTH_AUTHORIZE_URL}?${params.toString()}`;
}

async function fetchTokenEbayUsername(accessToken) {
  try {
    const resp = await fetch(EBAY_TRADING_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        "X-EBAY-API-SITEID": "0",
        "X-EBAY-API-COMPATIBILITY-LEVEL": EBAY_COMPATIBILITY_LEVEL,
        "X-EBAY-API-CALL-NAME": "GetUser",
        "X-EBAY-API-IAF-TOKEN": accessToken,
      },
      body: `<?xml version="1.0" encoding="utf-8"?><GetUserRequest xmlns="urn:ebay:apis:eBLBaseComponents"></GetUserRequest>`,
    });
    const xml = await resp.text();
    return extractXmlTag(xml, "UserID") || "";
  } catch (_) {
    return "";
  }
}

export async function exchangeEbayAuthCode(env, code) {
  const clientId = env.EBAY_CLIENT_ID || DEFAULT_EBAY_CLIENT_ID;
  const ruName = env.EBAY_RUNAME || DEFAULT_EBAY_RUNAME;
  if (!env.EBAY_CLIENT_SECRET) {
    throw new Error("Missing EBAY_CLIENT_SECRET on Worker.");
  }
  const basic = btoa(`${clientId}:${env.EBAY_CLIENT_SECRET}`);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: ruName,
  });

  const resp = await fetch(EBAY_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  const data = await resp.json();
  if (!resp.ok || !data.access_token) {
    throw new Error(`eBay OAuth exchange failed (${resp.status}): ${JSON.stringify(data)}`);
  }

  const username = await fetchTokenEbayUsername(data.access_token);
  if (username && username.toLowerCase() === "pikes1313") {
    return { blockedWrongAccount: true, username };
  }

  const now = Date.now();
  if (env.NLG_DB) {
    await env.NLG_DB.put(
      "ebay_oauth_v1",
      JSON.stringify({
        username: username || "NeonLlamaGarage",
        refresh_token: data.refresh_token,
        refresh_expires_at: now + (data.refresh_token_expires_in || 47304000) * 1000,
        updated_at: new Date(now).toISOString(),
      })
    );
    await env.NLG_DB.put(
      "ebay_access_token_v1",
      JSON.stringify({
        access_token: data.access_token,
        expires_at: now + Math.max(60, (data.expires_in || 7200) - 300) * 1000,
      })
    );
  }
  return { ...data, username };
}

export async function getValidEbayAccessToken(env) {
  const clientId = env.EBAY_CLIENT_ID || DEFAULT_EBAY_CLIENT_ID;
  if (!env.EBAY_CLIENT_SECRET) {
    throw new Error("EBAY_CLIENT_SECRET secret not configured.");
  }

  const now = Date.now();
  if (env.NLG_DB) {
    const cached = await env.NLG_DB.get("ebay_access_token_v1", "json");
    if (cached?.access_token && cached.expires_at > now) {
      return cached.access_token;
    }
  }

  let refreshToken = env.EBAY_REFRESH_TOKEN || "";
  if (env.NLG_DB) {
    const stored = await env.NLG_DB.get("ebay_oauth_v1", "json");
    if (stored?.refresh_token) refreshToken = stored.refresh_token;
  }
  if (!refreshToken) {
    throw new Error("No eBay refresh token found. Complete /api/ebay/auth-url or set EBAY_REFRESH_TOKEN.");
  }

  const basic = btoa(`${clientId}:${env.EBAY_CLIENT_SECRET}`);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });

  const resp = await fetch(EBAY_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  const data = await resp.json();
  if (!resp.ok || !data.access_token) {
    throw new Error(`eBay token refresh failed (${resp.status}): ${JSON.stringify(data)}`);
  }

  if (env.NLG_DB) {
    await env.NLG_DB.put(
      "ebay_access_token_v1",
      JSON.stringify({
        access_token: data.access_token,
        expires_at: now + Math.max(60, (data.expires_in || 7200) - 300) * 1000,
      })
    );
  }
  return data.access_token;
}

// -----------------------------------------------------------------------------
// 1B. EBAY COMMERCE MEDIA API (EPS) IMAGE UPLOAD & CACHE
// -----------------------------------------------------------------------------
const EBAY_MEDIA_BASE_URL = "https://apim.ebay.com/commerce/media/v1_beta/image";

export function isEpsUrl(url) {
  return typeof url === "string" && /^https:\/\/i\.ebayimg\.com\//i.test(url.trim());
}

async function fetchImageBytesForEps(env, imageUrl) {
  const cleanUrl = String(imageUrl || "").trim();
  const r2Match = cleanUrl.match(/^https:\/\/media\.neonllamagarage\.com\/([^?#]+)/i);
  if (r2Match && env.MEDIA_BUCKET) {
    const r2Key = decodeURIComponent(r2Match[1]);
    const obj = await env.MEDIA_BUCKET.get(r2Key);
    if (obj) {
      const buf = await obj.arrayBuffer();
      const contentType = obj.httpMetadata?.contentType || "image/jpeg";
      const filename = r2Key.split("/").pop() || "image.jpg";
      return { buf, contentType, filename };
    }
  }
  const resp = await fetch(cleanUrl, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; NeonLlamaGarage/1.0)" },
  });
  if (!resp.ok) {
    throw new Error(`Failed to fetch image bytes (${resp.status}) from ${cleanUrl}`);
  }
  const buf = await resp.arrayBuffer();
  const contentType = resp.headers.get("content-type") || "image/jpeg";
  const filename = cleanUrl.split("/").pop()?.split("?")[0] || "image.jpg";
  return { buf, contentType, filename };
}

async function uploadSingleImageToEbayEps(env, imageUrl, token) {
  const cleanUrl = String(imageUrl || "").trim();
  if (isEpsUrl(cleanUrl)) return cleanUrl;
  if (!cleanUrl.startsWith("https://")) {
    throw new Error(`Invalid image URL for EPS upload: ${cleanUrl}`);
  }

  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    // 1. Primary: create_image_from_url
    try {
      const urlResp = await fetch(`${EBAY_MEDIA_BASE_URL}/create_image_from_url`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ imageUrl: cleanUrl }),
      });
      const urlText = await urlResp.text();
      let urlData = {};
      try { urlData = JSON.parse(urlText); } catch (_) {}
      if (urlResp.ok && isEpsUrl(urlData?.imageUrl)) {
        return urlData.imageUrl.trim();
      }
      lastError = `create_image_from_url HTTP ${urlResp.status}: ${urlText.slice(0, 200)}`;
    } catch (err) {
      lastError = `create_image_from_url error: ${err.message}`;
    }

    // 2. Fallback: fetch bytes directly from R2/URL and upload via create_image_from_file
    try {
      const { buf, contentType, filename } = await fetchImageBytesForEps(env, cleanUrl);
      const form = new FormData();
      form.append("image", new Blob([buf], { type: contentType }), filename);
      const fileResp = await fetch(`${EBAY_MEDIA_BASE_URL}/create_image_from_file`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        body: form,
      });
      const fileText = await fileResp.text();
      let fileData = {};
      try { fileData = JSON.parse(fileText); } catch (_) {}
      if (fileResp.ok && isEpsUrl(fileData?.imageUrl)) {
        return fileData.imageUrl.trim();
      }
      lastError = `create_image_from_file HTTP ${fileResp.status}: ${fileText.slice(0, 200)}`;
    } catch (err) {
      lastError = `create_image_from_file error: ${err.message}`;
    }
  }

  throw new Error(`EPS upload failed after 2 attempts for ${cleanUrl}: ${lastError}`);
}

export async function ensureEbayEpsUrls(env, rawUrls) {
  const input = (Array.isArray(rawUrls) ? rawUrls : [])
    .map((u) => (typeof u === "string" ? u.trim() : ""))
    .filter((u) => u.startsWith("https://"));
  const uniqueInput = [...new Set(input)].slice(0, 12);
  if (uniqueInput.length === 0) return [];

  const cache = (env.NLG_DB ? await env.NLG_DB.get("ebay_eps_cache_v1", "json") : null) || {};
  let cacheDirty = false;
  let token = null;
  const epsUrls = [];

  for (const u of uniqueInput) {
    if (isEpsUrl(u)) {
      epsUrls.push(u);
      continue;
    }
    if (isEpsUrl(cache[u])) {
      epsUrls.push(cache[u]);
      continue;
    }
    if (!token) {
      token = await getValidEbayAccessToken(env);
    }
    const epsUrl = await uploadSingleImageToEbayEps(env, u, token);
    if (!isEpsUrl(epsUrl)) {
      throw new Error(`Strict EPS guardrail: non-EPS URL returned (${epsUrl})`);
    }
    cache[u] = epsUrl;
    cacheDirty = true;
    epsUrls.push(epsUrl);
  }

  if (cacheDirty && env.NLG_DB) {
    await env.NLG_DB.put("ebay_eps_cache_v1", JSON.stringify(cache));
  }

  // Strict guardrail: never allow non-EPS URLs to be returned
  if (epsUrls.some((u) => !isEpsUrl(u))) {
    throw new Error("Strict EPS guardrail: refusing to return non-i.ebayimg.com URLs.");
  }

  return epsUrls;
}

// -----------------------------------------------------------------------------
// 2. XML TRADING API TRANSPORT + SAFE PARSERS
// -----------------------------------------------------------------------------
function xmlEscape(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = String(xml).match(re);
  return m ? m[1].trim() : "";
}

function extractAllXmlBlocks(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "gi");
  const matches = [];
  let m;
  while ((m = re.exec(String(xml))) !== null) {
    matches.push(m[1]);
  }
  return matches;
}

async function callEbayTradingApi(env, callName, innerXml) {
  const token = await getValidEbayAccessToken(env);
  const fullXml = `<?xml version="1.0" encoding="utf-8"?>
<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">
  <ErrorLanguage>en_US</ErrorLanguage>
  <WarningLevel>High</WarningLevel>
  ${innerXml}
</${callName}Request>`;

  const resp = await fetch(EBAY_TRADING_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "text/xml; charset=utf-8",
      "X-EBAY-API-SITEID": "0",
      "X-EBAY-API-COMPATIBILITY-LEVEL": EBAY_COMPATIBILITY_LEVEL,
      "X-EBAY-API-CALL-NAME": callName,
      "X-EBAY-API-IAF-TOKEN": token,
    },
    body: fullXml,
  });

  const respXml = await resp.text();
  const ack = extractXmlTag(respXml, "Ack");
  const errorBlocks = extractAllXmlBlocks(respXml, "Errors");
  const hardErrors = [];
  const warnings = [];

  for (const eb of errorBlocks) {
    const sev = extractXmlTag(eb, "SeverityCode");
    const code = extractXmlTag(eb, "ErrorCode");
    const longMsg = extractXmlTag(eb, "LongMessage") || extractXmlTag(eb, "ShortMessage");
    if (sev === "Error") hardErrors.push(`[${code}] ${longMsg}`);
    else warnings.push(`[${code}] ${longMsg}`);
  }

  if (!resp.ok || (ack !== "Success" && ack !== "Warning")) {
    throw new Error(
      `eBay ${callName} failed (HTTP ${resp.status}, Ack=${ack || "None"}): ${
        hardErrors.join(" | ") || respXml.slice(0, 400)
      }`
    );
  }

  return { ack, xml: respXml, warnings };
}

// -----------------------------------------------------------------------------
// 3. COLLECTOR TITLE (<= 80 CHARS) & POLICY-SAFE HTML BUILDERS
// -----------------------------------------------------------------------------
export function buildEbayTitle(batch) {
  if (batch.ebayTitle && String(batch.ebayTitle).trim().length > 10) {
    return String(batch.ebayTitle).replace(/\s+/g, " ").trim().slice(0, 80);
  }
  const theme = String(batch.theme || "Custom").trim();
  const model = String(batch.model || "Diecast").trim();
  const planned = parseInt(batch.plannedTotal ?? 10, 10) || 10;

  // Prefer structured collector SEO keywords: Custom Hot Wheels + Model + Theme + Real Riders + Limited
  const candidates = [
    `Custom Hot Wheels ${model} "${theme}" 1/64 Real Riders Limited 1/${planned} Neon Llama`,
    `Custom Hot Wheels ${model} "${theme}" 1/64 Real Riders Diecast Neon Llama`,
    `Custom Hot Wheels ${model} "${theme}" 1/64 Real Riders Diecast`,
    `Custom Hot Wheels ${model} ${theme} 1/64 Real Riders`,
    `${model} "${theme}" Custom 1/64 Diecast Real Riders`,
  ];

  for (const c of candidates) {
    const clean = c.replace(/\s+/g, " ").trim();
    if (clean.length <= 80) return clean;
  }
  return candidates[candidates.length - 1].slice(0, 80).trim();
}

function inferVehicleMake(model = "") {
  const m = model.toLowerCase();
  if (/silverado|camaro|chevy|gasser|corvette|impala|nova|bel air/.test(m)) return "Chevrolet";
  if (/porsche|911|935/.test(m)) return "Porsche";
  if (/nissan|skyline|silvia|gt-r|datsun/.test(m)) return "Nissan";
  if (/vw|volkswagen|bug|beetle|kombi|bus/.test(m)) return "Volkswagen";
  if (/ford|mustang|bronco|f-150/.test(m)) return "Ford";
  if (/dodge|charger|challenger/.test(m)) return "Dodge";
  return "Hot Wheels";
}

function inferPrimaryColor(color = "") {
  const c = color.toLowerCase();
  if (c.includes("purple") || c.includes("violet") || c.includes("amethyst")) return "Purple";
  if (c.includes("silver") || c.includes("chrome")) return "Silver";
  if (c.includes("blue")) return "Blue";
  if (c.includes("pink")) return "Pink";
  if (c.includes("white")) return "White";
  if (c.includes("green")) return "Green";
  if (c.includes("red")) return "Red";
  if (c.includes("black")) return "Black";
  return color || "Multi-Color";
}

export function selectOrderedEbayGallery(batch) {
  const raw = [];
  const pushUrl = (u) => {
    if (
      typeof u === "string" &&
      u.startsWith("https://") &&
      !u.includes("drive.google.com") &&
      !u.endsWith(".mp4") &&
      !raw.includes(u)
    ) {
      raw.push(u);
    }
  };

  // Prioritize crisp front blister / white-bg hero shots first, and EXCLUDE Chase-only
  // photos so an eBay buyer never mistakes the rare variant photo for a guaranteed Chase!
  const allImgs = [batch.hero, batch.heroPhoto, ...(Array.isArray(batch.images) ? batch.images : [])].filter(Boolean);
  const nonChase = allImgs.filter((u) => !/CHASE/i.test(u));
  let preferredOrder;
  if (batch.buildMode === "package") {
    const packagedQty = parseInt(batch.totalStock ?? 0, 10) || 0;
    const cardedShots = nonChase.filter((u) => /IMG_PKG_F|IMG_PKG_WHT|IMG_PKG_CU/i.test(u));
    const printedCardShots = nonChase.filter((u) => /PKG_PRINT_F|PKG_PRINT_R|PKG_MASTER_F|PKG_MASTER_R/i.test(u));
    const otherShots = nonChase.filter((u) => !cardedShots.includes(u) && !printedCardShots.includes(u));
    // If a packaged unit is available, carded model is FIRST; if 0 units available, carded shot moves to LAST.
    preferredOrder = packagedQty > 0
      ? [...cardedShots, ...printedCardShots, ...otherShots]
      : [...printedCardShots, ...otherShots, ...cardedShots];
  } else {
    preferredOrder = [
      ...nonChase.filter((u) => /IMG_PKG_WHT|IMG_LOOSE_SINGLE/i.test(u)),
      ...nonChase.filter((u) => /IMG_PKG_F/i.test(u)),
      ...nonChase.filter((u) => /IMG_LOOSE|IMG_TOP|IMG_DCL_CU|IMG_PKG_CU|IMG_PKG_R/i.test(u)),
      ...nonChase,
    ];
  }
  preferredOrder.forEach(pushUrl);
  if (raw.length === 0) allImgs.forEach(pushUrl);
  return raw.slice(0, 12);
}

export function buildPolicySafeEbayHtml(batch) {
  const theme = xmlEscape(batch.theme || "Custom Edition");
  const model = xmlEscape(batch.model || "1/64 Diecast");
  const color = xmlEscape(batch.color || "Custom Finish");
  const planned = parseInt(batch.plannedTotal ?? 10, 10) || 10;

  // Strip external URLs, Pike's 13 legacy name, and eBay-flagged "chance/raffle" sentences
  let cleanStory = String(batch.desc || "")
    .replace(/Pike's\s*13\s*Garage/gi, "Neon Llama Garage")
    .replace(/https?:\/\/[^\s<"']+/gi, "")
    .replace(/neonllamagarage\.com/gi, "Neon Llama Garage")
    .replace(/[^.!?\n]*\b(chance|pulling|raffle|lottery|odds)\b[^.!?\n]*[.!?]?/gi, "")
    .trim();

  if (!cleanStory) {
    cleanStory = `<p>Handcrafted in our father-son custom studio, the <strong>Neon Llama Garage "${theme}" ${model}</strong> is a collector-grade 1:64 custom diecast build featuring bespoke artwork, genuine rubber Real Rider wheels, and custom collector blister packaging.</p>`;
  }

  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:760px;margin:0 auto;color:#1e293b;line-height:1.6;">
  <div style="background:#0f172a;color:#f8fafc;padding:20px 24px;border-radius:10px 10px 0 0;border-bottom:4px solid #06b6d4;">
    <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#22d3ee;font-weight:bold;">NEON LLAMA GARAGE • CUSTOM 1:64 COLLECTOR EDITION</div>
    <h1 style="margin:6px 0 0;font-size:22px;color:#ffffff;">"${theme}" — Custom ${model}</h1>
  </div>
  <div style="border:1px solid #cbd5e1;border-top:none;padding:24px;border-radius:0 0 10px 10px;background:#ffffff;">
    ${cleanStory}
    <h3 style="margin-top:20px;margin-bottom:10px;color:#0f172a;font-size:16px;border-bottom:1px solid #e2e8f0;padding-bottom:6px;">Build Specifications</h3>
    <ul style="margin:0;padding-left:20px;color:#334155;">
      <li><strong>Studio:</strong> Neon Llama Garage (Handcrafted Father-Son Custom Studio)</li>
      <li><strong>Base Casting:</strong> ${model} (1:64 Scale Diecast)</li>
      <li><strong>Edition / Livery:</strong> "${theme}" (${color})</li>
      <li><strong>Wheels:</strong> Authentic Rubber Real Rider Wheel Swap</li>
      <li><strong>Packaging:</strong> Resealed in Custom Collector Art Blister Card</li>
      <li><strong>Production Run:</strong> Micro-Batch Limited Run (${planned} Total Units Built)</li>
      <li><strong>Shipping:</strong> Fast &amp; Free USPS Ground Advantage in a Sturdy Box</li>
    </ul>
    <p style="margin-top:18px;font-size:13px;color:#64748b;background:#f8fafc;padding:12px;border-radius:6px;">
      <strong>Collector Note:</strong> Each Neon Llama Garage piece is individually hand-customized from an authentic 1:64 diecast casting and sealed on a custom collector card. Packed carefully in a crush-resistant shipping box.
    </p>
    <div style="margin-top:20px;padding:16px;background:#020c1b;border-radius:8px;border-top:3px solid #00f0ff;text-align:center;">
      <div style="font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:#22d3ee;font-weight:bold;margin-bottom:10px;">MORE FROM NEON LLAMA GARAGE</div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;">
        <a href="https://www.ebay.com/sch/i.html?_ssn=neonllamagarage&_nkw=Mattel+Brick+Shop" style="display:inline-block;padding:8px 14px;background:#0e7490;color:#ffffff;text-decoration:none;border-radius:6px;font-size:12px;font-weight:bold;">Shop Mattel Brick Shop Cards</a>
        <a href="https://www.ebay.com/sch/i.html?_ssn=neonllamagarage&_nkw=Custom+Hot+Wheels" style="display:inline-block;padding:8px 14px;background:#be185d;color:#ffffff;text-decoration:none;border-radius:6px;font-size:12px;font-weight:bold;">Shop Premium 1:64 Customs</a>
        <a href="https://www.ebay.com/sch/i.html?_ssn=neonllamagarage" style="display:inline-block;padding:8px 14px;background:#1e293b;color:#e2e8f0;text-decoration:none;border-radius:6px;font-size:12px;font-weight:bold;border:1px solid #334155;">View All Store Listings</a>
      </div>
    </div>
  </div>
</div>`;
}

// -----------------------------------------------------------------------------
// 4. CREATE OR VERIFY FIXED-PRICE LISTING (QUANTITY = 1 SCARCITY DRIP @ $59.99)
// -----------------------------------------------------------------------------
export async function createOrVerifyEbayListing(env, batch, { dryRun = false } = {}) {
  const callName = dryRun ? "VerifyAddFixedPriceItem" : "AddFixedPriceItem";
  const title = buildEbayTitle(batch);
  const htmlDesc = buildPolicySafeEbayHtml(batch);
  const rawGallery = selectOrderedEbayGallery(batch);
  if (rawGallery.length === 0) {
    throw new Error(`Batch ${batch.id} has no public HTTPS R2 photos for eBay.`);
  }
  const gallery = await ensureEbayEpsUrls(env, rawGallery);

  const price = Number(batch.ebayPrice || env.EBAY_PRICE_USD || DEFAULT_EBAY_PRICE_USD).toFixed(2);
  const postalCode = String(env.EBAY_POSTAL_CODE || "76052").trim();
  const locationText = String(env.EBAY_LOCATION || "Haslet, TX").trim();
  const dispatchDays = parseInt(env.EBAY_DISPATCH_DAYS || "2", 10) || 2;
  const make = inferVehicleMake(batch.model);
  const color = inferPrimaryColor(batch.color);
  const isTruck = /silverado|truck|hauler|delivery|van/i.test(batch.model || "");

  const pictureUrlsXml = gallery.map((u) => `<PictureURL>${xmlEscape(u)}</PictureURL>`).join("\n      ");

  const isPkgOnly = batch.buildMode === "package" && batch.sellCardOnlyVariant !== false;
  const packagedQty = Math.max(0, parseInt(batch.totalStock ?? 0, 10) || 0);
  const pkgPrice = Number(batch.ebayPrice || batch.price || 49.99).toFixed(2);
  const cardPrice = Number(batch.cardOnlyPrice || 14.99).toFixed(2);
  const cardDisplayQty = parseInt(batch.cardOnlyDisplayQty || 3, 10) || 3;

  const pricingAndQtyXml = isPkgOnly
    ? `<OutOfStockControl>true</OutOfStockControl>
    <Variations>
      <Variation>
        <SKU>${xmlEscape(batch.id)}-PKG</SKU>
        <StartPrice currencyID="USD">${pkgPrice}</StartPrice>
        <Quantity>${packagedQty}</Quantity>
        <VariationSpecifics>
          <NameValueList><Name>Package Option</Name><Value>Packaged Car</Value></NameValueList>
        </VariationSpecifics>
      </Variation>
      <Variation>
        <SKU>${xmlEscape(batch.id)}-CARD</SKU>
        <StartPrice currencyID="USD">${cardPrice}</StartPrice>
        <Quantity>${cardDisplayQty}</Quantity>
        <VariationSpecifics>
          <NameValueList><Name>Package Option</Name><Value>Card Back Only</Value></NameValueList>
        </VariationSpecifics>
      </Variation>
      <VariationSpecificsSet>
        <NameValueList>
          <Name>Package Option</Name>
          <Value>Packaged Car</Value>
          <Value>Card Back Only</Value>
        </NameValueList>
      </VariationSpecificsSet>
    </Variations>`
    : `<StartPrice currencyID="USD">${price}</StartPrice>
    <Quantity>1</Quantity>`;

  const innerXml = `
  <Item>
    <Title>${xmlEscape(title)}</Title>
    <SKU>${xmlEscape(batch.id)}</SKU>
    <Description><![CDATA[${htmlDesc}]]></Description>
    <PrimaryCategory>
      <CategoryID>${EBAY_DIECAST_CATEGORY_ID}</CategoryID>
    </PrimaryCategory>
    <CategoryMappingAllowed>true</CategoryMappingAllowed>
    <ConditionID>1000</ConditionID>
    <Country>US</Country>
    <Currency>USD</Currency>
    <DispatchTimeMax>${dispatchDays}</DispatchTimeMax>
    <ListingDuration>GTC</ListingDuration>
    <ListingType>FixedPriceItem</ListingType>
    <Location>${xmlEscape(locationText)}</Location>
    <PostalCode>${xmlEscape(postalCode)}</PostalCode>
    ${pricingAndQtyXml}
    <PictureDetails>
      ${pictureUrlsXml}
    </PictureDetails>
    <ItemSpecifics>
      <NameValueList><Name>Brand</Name><Value>Hot Wheels</Value></NameValueList>
      <NameValueList><Name>Scale</Name><Value>1:64</Value></NameValueList>
      <NameValueList><Name>Material</Name><Value>Diecast</Value></NameValueList>
      <NameValueList><Name>Vehicle Make</Name><Value>${xmlEscape(make)}</Value></NameValueList>
      <NameValueList><Name>Vehicle Type</Name><Value>${isTruck ? "Pickup Truck" : "Car"}</Value></NameValueList>
      <NameValueList><Name>Model</Name><Value>${xmlEscape(batch.model || "Custom")}</Value></NameValueList>
      <NameValueList><Name>Color</Name><Value>${xmlEscape(color)}</Value></NameValueList>
      <NameValueList><Name>Theme</Name><Value>${xmlEscape(batch.theme || "Custom")}</Value></NameValueList>
      <NameValueList><Name>Series</Name><Value>Neon Llama Garage Custom</Value></NameValueList>
      <NameValueList><Name>Customized</Name><Value>Yes</Value></NameValueList>
      <NameValueList>
        <Name>Features</Name>
        <Value>Custom Built/Converted</Value>
        <Value>Limited Edition</Value>
        <Value>Unopened Box</Value>
      </NameValueList>
    </ItemSpecifics>
    <ShippingDetails>
      <ShippingType>Flat</ShippingType>
      <ShippingServiceOptions>
        <ShippingServicePriority>1</ShippingServicePriority>
        <ShippingService>USPSParcel</ShippingService>
        <FreeShipping>true</FreeShipping>
        <ShippingServiceCost currencyID="USD">0.00</ShippingServiceCost>
        <ShippingServiceAdditionalCost currencyID="USD">0.00</ShippingServiceAdditionalCost>
      </ShippingServiceOptions>
    </ShippingDetails>
    <ShipToLocations>US</ShipToLocations>
    <ShippingPackageDetails>
      <ShippingPackage>PackageThickEnvelope</ShippingPackage>
      <WeightMajor unit="lbs">0</WeightMajor>
      <WeightMinor unit="oz">6</WeightMinor>
    </ShippingPackageDetails>
    <ReturnPolicy>
      <ReturnsAcceptedOption>ReturnsNotAccepted</ReturnsAcceptedOption>
    </ReturnPolicy>
  </Item>`;

  const res = await callEbayTradingApi(env, callName, innerXml);
  const itemId = extractXmlTag(res.xml, "ItemID");
  return {
    dryRun,
    itemId,
    ebayUrl: itemId && itemId !== "0" ? `https://www.ebay.com/itm/${itemId}` : null,
    title,
    price: Number(price),
    galleryCount: gallery.length,
    warnings: res.warnings,
  };
}

// -----------------------------------------------------------------------------
// 5. REPLENISH SCARCITY DRIP QUANTITY OR END LISTING
// -----------------------------------------------------------------------------
export async function reviseEbayQuantity(env, itemId, quantity = 1) {
  const innerXml = `
  <InventoryStatus>
    <ItemID>${xmlEscape(itemId)}</ItemID>
    <Quantity>${Math.max(0, parseInt(quantity, 10) || 0)}</Quantity>
  </InventoryStatus>`;
  return callEbayTradingApi(env, "ReviseInventoryStatus", innerXml);
}

export async function endEbayListing(env, itemId, reason = "NotAvailable") {
  if (!itemId) return { skipped: true };
  try {
    const innerXml = `
  <ItemID>${xmlEscape(itemId)}</ItemID>
  <EndingReason>${xmlEscape(reason)}</EndingReason>`;
    const res = await callEbayTradingApi(env, "EndFixedPriceItem", innerXml);
    return { ended: true, itemId, warnings: res.warnings };
  } catch (err) {
    // Error 1047 = Auction/listing has already been closed (e.g. sold its single unit)
    if (String(err.message).includes("[1047]") || /already.*closed|ended/i.test(err.message)) {
      return { ended: true, alreadyEnded: true, itemId };
    }
    throw err;
  }
}

function isPackageBatch(batch) {
  return Boolean(
    batch &&
    (batch.buildMode === "package" || String(batch.mode || "").toLowerCase().includes("package"))
  );
}

// Strictly for Custom Package Card-Only listings (cardOnlyEbayItemId).
// Tries ReviseInventoryStatus first (handles Active & Out-of-Stock GTC items),
// then falls back to RelistFixedPriceItem when all 3 sold and eBay ended the listing.
export async function ensurePackageCardListingQty(env, batch, targetQty = 3, { liveStatus = null } = {}) {
  const oldItemId = String(batch?.cardOnlyEbayItemId || "").trim();
  const qty = Math.max(1, parseInt(targetQty, 10) || 3);
  if (!oldItemId) {
    return { ok: false, action: "missing_id", itemId: "", previousItemId: "", error: "Missing cardOnlyEbayItemId" };
  }

  let reviseErrMsg = "";
  const isKnownEnded = liveStatus === "Completed" || liveStatus === "Ended";
  if (!isKnownEnded) {
    try {
      const res = await reviseEbayQuantity(env, oldItemId, qty);
      return {
        ok: true,
        action: "revised",
        itemId: oldItemId,
        previousItemId: oldItemId,
        warnings: res.warnings || [],
      };
    } catch (err) {
      reviseErrMsg = err?.message || String(err);
    }
  }

  try {
    const relistRes = await callEbayTradingApi(
      env,
      "RelistFixedPriceItem",
      `<Item><ItemID>${xmlEscape(oldItemId)}</ItemID><Quantity>${qty}</Quantity></Item>`
    );
    const newItemId = extractXmlTag(relistRes.xml, "ItemID");
    if (newItemId && newItemId !== "0") {
      return {
        ok: true,
        action: "relisted",
        itemId: newItemId,
        previousItemId: oldItemId,
        warnings: relistRes.warnings || [],
      };
    }
    return {
      ok: false,
      action: "error",
      itemId: oldItemId,
      previousItemId: oldItemId,
      error: `RelistFixedPriceItem returned no valid ItemID${reviseErrMsg ? ` (revise err: ${reviseErrMsg})` : ""}`,
    };
  } catch (relistErr) {
    const relistErrMsg = relistErr?.message || String(relistErr);
    return {
      ok: false,
      action: "error",
      itemId: oldItemId,
      previousItemId: oldItemId,
      error: reviseErrMsg ? `revise: ${reviseErrMsg} | relist: ${relistErrMsg}` : relistErrMsg,
    };
  }
}

async function reconcilePackageCardOnlyListings(env, batches, now, { force = false } = {}) {
  const summary = { checked: 0, refilled: 0, errors: 0, batchesChanged: false, details: [] };
  const ebay = await getEbayStatus(env);
  if (!ebay.oauthReady) return summary;

  if (!force) {
    const lastCheck = parseInt((await env.NLG_DB.get("pkg_card_reconcile_last_ms")) || "0", 10) || 0;
    if (now - lastCheck < 15 * 60 * 1000) return summary;
  }
  await env.NLG_DB.put("pkg_card_reconcile_last_ms", String(now));

  const targets = batches.filter((b) => isPackageBatch(b) && Boolean(String(b.cardOnlyEbayItemId || "").trim()));
  if (targets.length === 0) return summary;

  for (const batch of targets) {
    const itemId = String(batch.cardOnlyEbayItemId).trim();
    summary.checked++;
    try {
      const gi = await callEbayTradingApi(
        env,
        "GetItem",
        `<ItemID>${xmlEscape(itemId)}</ItemID>
  <OutputSelector>Item.SellingStatus.ListingStatus</OutputSelector>
  <OutputSelector>Item.SellingStatus.QuantitySold</OutputSelector>
  <OutputSelector>Item.Quantity</OutputSelector>
  <OutputSelector>Item.Title</OutputSelector>`
      );
      const listingStatus = extractXmlTag(gi.xml, "ListingStatus");
      const totalQty = parseInt(extractXmlTag(gi.xml, "Quantity") || "0", 10) || 0;
      const soldQty = parseInt(extractXmlTag(gi.xml, "QuantitySold") || "0", 10) || 0;
      const available = Math.max(0, totalQty - soldQty);
      const title = extractXmlTag(gi.xml, "Title") || `${batch.theme || ""} ${batch.model || ""}`.trim();

      const needsRefill = listingStatus !== "Active" || available < 3;
      if (!needsRefill) {
        batch.unitProgress = batch.unitProgress || {};
        if (batch.unitProgress.cardsListed !== 3) {
          batch.unitProgress.cardsListed = 3;
          summary.batchesChanged = true;
        }
        summary.details.push({ id: batch.id, title, itemId, status: listingStatus, available, action: "ok" });
        continue;
      }

      const refill = await ensurePackageCardListingQty(env, batch, 3, { liveStatus: listingStatus });
      batch.unitProgress = batch.unitProgress || {};
      if (refill.ok) {
        batch.cardOnlyEbayItemId = refill.itemId;
        batch.unitProgress.cardsListed = 3;
        batch.unitProgress.cardsLastRefilledAt = new Date(now).toISOString();
        summary.batchesChanged = true;
        summary.refilled++;
        summary.details.push({
          id: batch.id,
          title,
          previousItemId: itemId,
          itemId: refill.itemId,
          previousStatus: listingStatus,
          previousAvailable: available,
          action: refill.action,
        });
        const modeLabel =
          refill.action === "relisted"
            ? `Relisted fresh Qty 3 (${itemId} → ${refill.itemId})`
            : `Revised live listing (${available} → 3)`;
        await sendTelegramAlert(
          env,
          `🃏 *CARD-ONLY AUTO-REFILL!* (${batch.id})\n*${title}*\n• Previous: \`${listingStatus || "Unknown"}\`, Available: *${available}*\n• 🔄 ${modeLabel}\n• https://www.ebay.com/itm/${refill.itemId}`
        );
      } else {
        batch.unitProgress.cardsListed = listingStatus === "Active" ? available : 0;
        summary.batchesChanged = true;
        summary.errors++;
        summary.details.push({
          id: batch.id,
          title,
          itemId,
          previousStatus: listingStatus,
          previousAvailable: available,
          action: "error",
          error: refill.error,
        });
        await sendTelegramAlert(
          env,
          `⚠️ *CARD-ONLY AUTO-REFILL FAILED!* (${batch.id})\n*${title}*\n• ItemID: \`${itemId}\` (${listingStatus || "Unknown"}, Avail: ${available})\n• Error: ${refill.error}`
        );
      }
    } catch (err) {
      summary.errors++;
      summary.details.push({
        id: batch.id,
        itemId,
        action: "get_item_error",
        error: err?.message || String(err),
      });
    }
  }

  return summary;
}

// -----------------------------------------------------------------------------
// 6. POLL RECENT COMPLETED EBAY ORDERS (15-MIN CHRONOS SYNC)
// -----------------------------------------------------------------------------
export async function fetchRecentEbaySales(env, lookbackHours = 48) {
  const now = Date.now();
  const fromIso = new Date(now - lookbackHours * 3600 * 1000).toISOString();
  const toIso = new Date(now).toISOString();

  const innerXml = `
  <CreateTimeFrom>${fromIso}</CreateTimeFrom>
  <CreateTimeTo>${toIso}</CreateTimeTo>
  <OrderRole>Seller</OrderRole>
  <OrderStatus>Completed</OrderStatus>
  <Pagination>
    <EntriesPerPage>50</EntriesPerPage>
    <PageNumber>1</PageNumber>
  </Pagination>`;

  const res = await callEbayTradingApi(env, "GetOrders", innerXml);
  const orderBlocks = extractAllXmlBlocks(res.xml, "Order");
  const lineSales = [];

  for (const ob of orderBlocks) {
    const orderId = extractXmlTag(ob, "OrderID");
    const buyerUserId = extractXmlTag(ob, "BuyerUserID");
    const shipBlock = extractXmlTag(ob, "ShippingAddress");
    const shipName = extractXmlTag(shipBlock, "Name");
    const shipCity = extractXmlTag(shipBlock, "CityName");
    const shipState = extractXmlTag(shipBlock, "StateOrProvince");
    const amountPaid = extractXmlTag(ob, "AmountPaid");

    const txBlocks = extractAllXmlBlocks(ob, "Transaction");
    for (const tx of txBlocks) {
      const orderLineItemId = extractXmlTag(tx, "OrderLineItemID") || `${orderId}-${extractXmlTag(tx, "TransactionID")}`;
      const qtyPurchased = parseInt(extractXmlTag(tx, "QuantityPurchased") || "1", 10) || 1;
      const itemBlock = extractXmlTag(tx, "Item");
      const itemId = extractXmlTag(itemBlock, "ItemID");
      const variationBlock = extractXmlTag(tx, "Variation");
      const sku = extractXmlTag(variationBlock, "SKU") || extractXmlTag(tx, "SKU") || extractXmlTag(itemBlock, "SKU");
      const title = extractXmlTag(itemBlock, "Title");

      if (orderLineItemId && (sku || itemId)) {
        lineSales.push({
          orderId,
          orderLineItemId,
          itemId,
          sku,
          title,
          qtyPurchased,
          amountPaid,
          buyerUserId,
          shipTo: [shipName, shipCity, shipState].filter(Boolean).join(", "),
        });
      }
    }
  }
  return lineSales;
}

// -----------------------------------------------------------------------------
// 7. DUAL-TRACK CUSTOM CARD & DONOR CAR LISTING ENGINE
// -----------------------------------------------------------------------------
const EBAY_CARDS_CATEGORY_ID = "183050";

export function normalizeSkuToken(id) {
  return String(id || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").replace(/^(MBS)-(\d+)/, "$1$2");
}

export function calculateDonorCarPrices(setCost, targetProfit = 6.00, shippingPackCost = 8.25) {
  const cost = Number(setCost) || 0;
  if (cost <= 0) {
    return { standardPrice: 49.99, premiumPrice: 54.99, estimatedFees: 0 };
  }
  const effectiveKeepRate = 0.845;
  const fixedFee = 0.40;
  const profit = Number(targetProfit ?? 6.00);
  const shipPack = Number(shippingPackCost ?? 8.25);
  const rawStandard = (cost + shipPack + profit + fixedFee) / effectiveKeepRate;
  const standardPrice = Math.ceil(rawStandard) - 0.01;
  const premiumPrice = standardPrice + 5.00;
  const estimatedFees = Number((standardPrice * (1 - effectiveKeepRate) + fixedFee).toFixed(2));
  return {
    standardPrice: Number(standardPrice.toFixed(2)),
    premiumPrice: Number(premiumPrice.toFixed(2)),
    estimatedFees,
  };
}

export function buildCardOnlyCrossLinkBanner(storeLimitedCustomsUrl) {
  if (!storeLimitedCustomsUrl) return "";
  return `<div style="border: 2px solid #ff2a85; background: #12121a; color: #ffffff; padding: 14px; border-radius: 8px; margin-bottom: 18px; font-family: Arial, sans-serif;">
  <strong>🔥 Want it sealed with the car inside a clamshell protector?</strong><br/>
  Check out our limited-run completed cars currently in stock (ships boxed in a collector protector):<br/>
  <a href="${xmlEscape(storeLimitedCustomsUrl)}" style="color: #00f0ff; font-weight: bold; text-decoration: underline;">👉 Browse Available Complete Custom Cars in Our Store</a>
</div>`;
}

function injectInsideMainDescBox(cleanedHtml, calloutHtml) {
  const boxOpenRe = /(<div style="border:1px solid #cbd5e1;border-top:none;padding:20px;border-radius:0 0 10px 10px;background:#ffffff;">)/i;
  if (boxOpenRe.test(cleanedHtml)) {
    return cleanedHtml.replace(boxOpenRe, `$1\n          ${calloutHtml}`);
  }
  return `${calloutHtml}\n${cleanedHtml}`;
}

export function buildWithCarCrossLinkBanner(cardOnlyItemId, cardPrice = "13.99") {
  if (!cardOnlyItemId) return "";
  return `<!-- NLG_CARD_CROSSLINK_START --><div style="border:2px solid #00f0ff;background:#0b132b;color:#ffffff;padding:14px 16px;border-radius:8px;margin-bottom:16px;font-family:Arial,Helvetica,sans-serif;font-size:14px;"><strong style="color:#22d3ee;">🛠️ Building your own custom?</strong><br/>Get just the print-to-order custom card (no car included) for <strong>$${xmlEscape(cardPrice)} + $2 Shipping</strong>:<br/><a href="https://www.ebay.com/itm/${xmlEscape(cardOnlyItemId)}" style="color:#ff2a85;font-weight:bold;text-decoration:underline;">👉 Click here to view the Card-Only Listing</a></div><!-- NLG_CARD_CROSSLINK_END -->`;
}

export function buildCarDescriptionWithCardLink(baseHtml, cardOnlyItemId, cardPrice = "13.99") {
  const cleaned = String(baseHtml || "")
    .replace(/<!--\s*NLG_CARD_CROSSLINK_START\s*-->[\s\S]*?<!--\s*NLG_CARD_CROSSLINK_END\s*-->/g, "")
    .replace(/<div[^>]*>\s*<strong>🛠️ Building your own custom\?<\/strong>[\s\S]*?<\/div>/gi, "")
    .trim();
  if (!cardOnlyItemId) return cleaned;
  const callout = buildWithCarCrossLinkBanner(cardOnlyItemId, cardPrice);
  return injectInsideMainDescBox(cleaned, callout);
}

export function buildCardDescriptionWithCarLink(baseHtml, carItemId) {
  const cleaned = String(baseHtml || "").replace(/<!--\s*NLG_CAR_CROSSLINK_START\s*-->[\s\S]*?<!--\s*NLG_CAR_CROSSLINK_END\s*-->/g, "").trim();
  if (!carItemId) return cleaned;
  const callout = `<!-- NLG_CAR_CROSSLINK_START --><div style="border:2px solid #00f0ff;background:#0b132b;color:#ffffff;padding:14px 16px;border-radius:8px;margin-bottom:16px;font-family:Arial,Helvetica,sans-serif;font-size:14px;"><strong style="color:#22d3ee;">🔥 Packaged Car In-Stock!</strong><br/>Want the complete sealed 1:64 car + custom card? <a href="https://www.ebay.com/itm/${xmlEscape(carItemId)}" style="color:#ffe600;font-weight:bold;text-decoration:underline;">👉 View the Packaged Car Listing on eBay</a></div><!-- NLG_CAR_CROSSLINK_END -->`;
  return injectInsideMainDescBox(cleaned, callout);
}

export function buildCardOnlyEbayHtml(design, settings = {}) {
  const banner = buildCardOnlyCrossLinkBanner(settings.storeLimitedCustomsUrl);
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:780px;margin:0 auto;background:#0b0f19;color:#e2e8f0;padding:24px;border-radius:12px;border:1px solid #1e293b;">
  <div style="border: 2px solid #ef4444; background: #2a0a12; color: #fecaca; padding: 14px; border-radius: 8px; margin-bottom: 16px; font-size: 15px;">
    <strong>⚠️ IMPORTANT: CUSTOM COLLECTOR CARD BACK ONLY — NO DIECAST CAR INCLUDED!</strong><br/>
    This listing is for the custom printed collector card only (no car, no blister, no clamshell).
  </div>
  ${banner}
  <h2 style="margin:0 0 8px 0;color:#00f0ff;font-size:20px;">Neon Llama Garage — Custom Collector Card Back Only (No Car)</h2>
  <p style="margin:0 0 14px 0;color:#cbd5e1;font-size:14px;"><strong>${xmlEscape(design.car_name)}</strong> (${xmlEscape(design.theme_category || "Custom Series")}) — <em>Standard Mainline Size (4.25" x 6.5") — Car NOT Included</em></p>
  <ul style="font-size:14px;line-height:1.7;color:#cbd5e1;padding-left:18px;">
    <li><strong>Card Size:</strong> Standard Mainline (4.25" x 6.5")</li>
    <li><strong>Print Finish:</strong> High-resolution UV-cured / precision cut heavy cardstock</li>
    <li><strong>Shipping:</strong> Tracked eBay Standard Envelope in a 6x9 Kraft Envelope with rigid stiffener ($2.00)</li>
  </ul>
</div>`;
}

export function buildWithCarEbayHtml(design, run, settings = {}) {
  const banner = buildWithCarCrossLinkBanner(design.card_only_ebay_item_id);
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:780px;margin:0 auto;background:#0b0f19;color:#e2e8f0;padding:24px;border-radius:12px;border:1px solid #1e293b;">
  ${banner}
  <h2 style="margin:0 0 8px 0;color:#00f0ff;font-size:20px;">Neon Llama Garage — Sealed Custom Packaged Diecast Car</h2>
  <p style="margin:0 0 14px 0;color:#cbd5e1;font-size:14px;"><strong>${xmlEscape(design.car_name)}</strong> (${xmlEscape(design.theme_category || "Custom Series")}) — Limited Run (${xmlEscape(run.run_id)})</p>
  <ul style="font-size:14px;line-height:1.7;color:#cbd5e1;padding-left:18px;">
    <li><strong>Includes:</strong> Authentic 1:64 ${xmlEscape(run.source_set_name || "Donor")} car sealed on custom Neon Llama collector card</li>
    <li><strong>Card Sizes:</strong> Standard Mainline (4.25" x 6.5") or Premium Car Culture (5.25" x 6.5")</li>
    <li><strong>Protection &amp; Shipping:</strong> Ships in a 7x5x2 crush-resistant box inside a collector clamshell protector via USPS Ground Advantage</li>
  </ul>
</div>`;
}

export async function reviseEbayVariationQuantity(env, itemId, sku, quantity = 10) {
  const innerXml = `
  <InventoryStatus>
    <ItemID>${xmlEscape(itemId)}</ItemID>
    <SKU>${xmlEscape(sku)}</SKU>
    <Quantity>${Math.max(0, parseInt(quantity, 10) || 0)}</Quantity>
  </InventoryStatus>`;
  return callEbayTradingApi(env, "ReviseInventoryStatus", innerXml);
}

export async function createOrVerifyCardOnlyListing(env, design, settings = {}, { dryRun = false } = {}) {
  const callName = dryRun ? "VerifyAddFixedPriceItem" : "AddFixedPriceItem";
  const cleanId = normalizeSkuToken(design.design_id);
  const stdSku = `NLG-CARD-${cleanId}-STD`;
  const prmSku = `NLG-CARD-${cleanId}-PRM`;
  const stdPrice = Number(design.standard_price ?? 13.99).toFixed(2);
  const prmPrice = Number(design.premium_price ?? 15.99).toFixed(2);
  const title = `Custom Card Only (NO CAR): ${design.car_name} (${design.theme_category || "Custom"})`.replace(/\s+/g, " ").trim().slice(0, 80);
  const rawGallery = (Array.isArray(design.hero_image_urls) ? design.hero_image_urls : []).filter((u) => /^https:\/\//i.test(String(u || ""))).slice(0, 12);
  if (rawGallery.length === 0) {
    throw new Error(`Design ${design.design_id} needs at least 1 public HTTPS image URL (upload photos to R2 first).`);
  }
  const gallery = await ensureEbayEpsUrls(env, rawGallery);
  const pictureUrlsXml = gallery.map((u) => `<PictureURL>${xmlEscape(u)}</PictureURL>`).join("\n      ");
  const storefrontXml = settings.storeCustomCardsCatId
    ? `<Storefront><StoreCategoryID>${xmlEscape(settings.storeCustomCardsCatId)}</StoreCategoryID></Storefront>`
    : "";
  const postalCode = String(env.EBAY_POSTAL_CODE || "76052").trim();
  const locationText = String(env.EBAY_LOCATION || "Haslet, TX").trim();
  const dispatchDays = parseInt(env.EBAY_DISPATCH_DAYS || "2", 10) || 2;
  const includePremium = Boolean(design.include_premium);
  const pricingXml = includePremium
    ? `<Variations>
      <Variation>
        <SKU>${xmlEscape(stdSku)}</SKU>
        <StartPrice currencyID="USD">${stdPrice}</StartPrice>
        <Quantity>10</Quantity>
        <VariationSpecifics>
          <NameValueList><Name>Card Size</Name><Value>Standard Mainline (4.25" x 6.5")</Value></NameValueList>
        </VariationSpecifics>
      </Variation>
      <Variation>
        <SKU>${xmlEscape(prmSku)}</SKU>
        <StartPrice currencyID="USD">${prmPrice}</StartPrice>
        <Quantity>10</Quantity>
        <VariationSpecifics>
          <NameValueList><Name>Card Size</Name><Value>Premium Car Culture (5.25" x 6.5")</Value></NameValueList>
        </VariationSpecifics>
      </Variation>
      <VariationSpecificsSet>
        <NameValueList>
          <Name>Card Size</Name>
          <Value>Standard Mainline (4.25" x 6.5")</Value>
          <Value>Premium Car Culture (5.25" x 6.5")</Value>
        </NameValueList>
      </VariationSpecificsSet>
    </Variations>`
    : `<StartPrice currencyID="USD">${stdPrice}</StartPrice>
    <Quantity>10</Quantity>`;

  const innerXml = `
  <Item>
    <Title>${xmlEscape(title)}</Title>
    <SKU>${xmlEscape(includePremium ? `NLG-CARD-${cleanId}` : stdSku)}</SKU>
    <Description><![CDATA[${buildCardOnlyEbayHtml(design, settings)}]]></Description>
    <PrimaryCategory><CategoryID>${EBAY_CARDS_CATEGORY_ID}</CategoryID></PrimaryCategory>
    ${storefrontXml}
    <CategoryMappingAllowed>true</CategoryMappingAllowed>
    <ConditionID>4000</ConditionID>
    <Country>US</Country>
    <Currency>USD</Currency>
    <DispatchTimeMax>${dispatchDays}</DispatchTimeMax>
    <ListingDuration>GTC</ListingDuration>
    <ListingType>FixedPriceItem</ListingType>
    <Location>${xmlEscape(locationText)}</Location>
    <PostalCode>${xmlEscape(postalCode)}</PostalCode>
    <OutOfStockControl>true</OutOfStockControl>
    ${pricingXml}
    <PictureDetails>${pictureUrlsXml}</PictureDetails>
    <ItemSpecifics>
      <NameValueList><Name>Type</Name><Value>Non-Sport Trading Card</Value></NameValueList>
      <NameValueList><Name>Franchise</Name><Value>${xmlEscape(design.theme_category || "Custom Diecast Art")}</Value></NameValueList>
      <NameValueList><Name>Manufacturer</Name><Value>Neon Llama Garage</Value></NameValueList>
    </ItemSpecifics>
    <ShippingDetails>
      <ShippingType>Flat</ShippingType>
      <ShippingServiceOptions>
        <ShippingServicePriority>1</ShippingServicePriority>
        <ShippingService>US_eBayStandardEnvelope</ShippingService>
        <FreeShipping>false</FreeShipping>
        <ShippingServiceCost currencyID="USD">2.00</ShippingServiceCost>
        <ShippingServiceAdditionalCost currencyID="USD">0.00</ShippingServiceAdditionalCost>
      </ShippingServiceOptions>
    </ShippingDetails>
    <ShipToLocations>US</ShipToLocations>
    <ShippingPackageDetails>
      <ShippingPackage>Letter</ShippingPackage>
      <WeightMajor unit="lbs">0</WeightMajor>
      <WeightMinor unit="oz">2</WeightMinor>
    </ShippingPackageDetails>
    <ReturnPolicy><ReturnsAcceptedOption>ReturnsNotAccepted</ReturnsAcceptedOption></ReturnPolicy>
  </Item>`;

  const res = await callEbayTradingApi(env, callName, innerXml);
  const itemId = extractXmlTag(res.xml, "ItemID");
  return {
    dryRun,
    itemId,
    ebayUrl: itemId && itemId !== "0" ? `https://www.ebay.com/itm/${itemId}` : null,
    title,
    standardPrice: Number(stdPrice),
    premiumPrice: Number(prmPrice),
    warnings: res.warnings,
  };
}

export async function createOrVerifyDonorCarListing(env, design, run, settings = {}, { dryRun = false } = {}) {
  const callName = dryRun ? "VerifyAddFixedPriceItem" : "AddFixedPriceItem";
  const cleanRunId = normalizeSkuToken(run.run_id);
  const stdSku = `NLG-CAR-${cleanRunId}-STD`;
  const prmSku = `NLG-CAR-${cleanRunId}-PRM`;
  const prices = calculateDonorCarPrices(run.set_acquisition_cost, run.target_net_profit ?? 6.00, run.shipping_pack_cost ?? 8.25);
  const stdPrice = Number(prices.standardPrice).toFixed(2);
  const prmPrice = Number(prices.premiumPrice).toFixed(2);
  const totalQty = Math.max(1, parseInt(run.qty_on_hand ?? 1, 10) || 1);
  const lastUnitPref = String(run.last_unit_size || "PRM").toUpperCase() === "STD" ? "STD" : "PRM";
  const stdQty = totalQty === 1 ? (lastUnitPref === "STD" ? 1 : 0) : Math.floor(totalQty / 2);
  const prmQty = totalQty === 1 ? (lastUnitPref === "PRM" ? 1 : 0) : Math.ceil(totalQty / 2);

  const title = `Custom Sealed ${design.car_name} (${design.theme_category || "Limited"}) + Protector`.replace(/\s+/g, " ").trim().slice(0, 80);
  const rawGallery = (Array.isArray(design.hero_image_urls) ? design.hero_image_urls : []).filter((u) => /^https:\/\//i.test(String(u || ""))).slice(0, 12);
  if (rawGallery.length === 0) {
    throw new Error(`Design ${design.design_id} needs at least 1 public HTTPS image URL for eBay.`);
  }
  const gallery = await ensureEbayEpsUrls(env, rawGallery);
  const pictureUrlsXml = gallery.map((u) => `<PictureURL>${xmlEscape(u)}</PictureURL>`).join("\n      ");
  const storefrontXml = settings.storeCustomCardsCatId
    ? `<Storefront><StoreCategoryID>${xmlEscape(settings.storeCustomCardsCatId)}</StoreCategoryID>${settings.storeLimitedCustomsCatId ? `<StoreCategory2ID>${xmlEscape(settings.storeLimitedCustomsCatId)}</StoreCategory2ID>` : ""}</Storefront>`
    : "";
  const shipCharge = Number(run.shipping_charge ?? 6.99).toFixed(2);
  const postalCode = String(env.EBAY_POSTAL_CODE || "76052").trim();
  const locationText = String(env.EBAY_LOCATION || "Haslet, TX").trim();
  const dispatchDays = parseInt(env.EBAY_DISPATCH_DAYS || "2", 10) || 2;

  const includePremium = Boolean(run.include_premium);
  const pricingXml = includePremium
    ? `<Variations>
      <Variation>
        <SKU>${xmlEscape(stdSku)}</SKU>
        <StartPrice currencyID="USD">${stdPrice}</StartPrice>
        <Quantity>${stdQty}</Quantity>
        <VariationSpecifics>
          <NameValueList><Name>Card Size</Name><Value>Standard Mainline (4.25" x 6.5")</Value></NameValueList>
        </VariationSpecifics>
      </Variation>
      <Variation>
        <SKU>${xmlEscape(prmSku)}</SKU>
        <StartPrice currencyID="USD">${prmPrice}</StartPrice>
        <Quantity>${prmQty}</Quantity>
        <VariationSpecifics>
          <NameValueList><Name>Card Size</Name><Value>Premium Car Culture (5.25" x 6.5")</Value></NameValueList>
        </VariationSpecifics>
      </Variation>
      <VariationSpecificsSet>
        <NameValueList>
          <Name>Card Size</Name>
          <Value>Standard Mainline (4.25" x 6.5")</Value>
          <Value>Premium Car Culture (5.25" x 6.5")</Value>
        </NameValueList>
      </VariationSpecificsSet>
    </Variations>`
    : `<StartPrice currencyID="USD">${stdPrice}</StartPrice>
    <Quantity>${totalQty}</Quantity>`;

  const innerXml = `
  <Item>
    <Title>${xmlEscape(title)}</Title>
    <SKU>${xmlEscape(includePremium ? `NLG-CAR-${cleanRunId}` : stdSku)}</SKU>
    <Description><![CDATA[${buildWithCarEbayHtml(design, run, settings)}]]></Description>
    <PrimaryCategory><CategoryID>${EBAY_DIECAST_CATEGORY_ID}</CategoryID></PrimaryCategory>
    ${storefrontXml}
    <CategoryMappingAllowed>true</CategoryMappingAllowed>
    <ConditionID>1000</ConditionID>
    <Country>US</Country>
    <Currency>USD</Currency>
    <DispatchTimeMax>${dispatchDays}</DispatchTimeMax>
    <ListingDuration>GTC</ListingDuration>
    <ListingType>FixedPriceItem</ListingType>
    <Location>${xmlEscape(locationText)}</Location>
    <PostalCode>${xmlEscape(postalCode)}</PostalCode>
    <OutOfStockControl>false</OutOfStockControl>
    ${pricingXml}
    <PictureDetails>${pictureUrlsXml}</PictureDetails>
    <ItemSpecifics>
      <NameValueList><Name>Brand</Name><Value>Hot Wheels</Value></NameValueList>
      <NameValueList><Name>Scale</Name><Value>1:64</Value></NameValueList>
      <NameValueList><Name>Material</Name><Value>Diecast</Value></NameValueList>
      <NameValueList><Name>Model</Name><Value>${xmlEscape(design.car_name || "Custom")}</Value></NameValueList>
      <NameValueList><Name>Theme</Name><Value>${xmlEscape(design.theme_category || "Custom")}</Value></NameValueList>
      <NameValueList><Name>Customized</Name><Value>Yes</Value></NameValueList>
    </ItemSpecifics>
    <ShippingDetails>
      <ShippingType>Flat</ShippingType>
      <ShippingServiceOptions>
        <ShippingServicePriority>1</ShippingServicePriority>
        <ShippingService>USPSParcel</ShippingService>
        <FreeShipping>${Number(shipCharge) <= 0 ? "true" : "false"}</FreeShipping>
        <ShippingServiceCost currencyID="USD">${shipCharge}</ShippingServiceCost>
        <ShippingServiceAdditionalCost currencyID="USD">0.00</ShippingServiceAdditionalCost>
      </ShippingServiceOptions>
    </ShippingDetails>
    <ShipToLocations>US</ShipToLocations>
    <ShippingPackageDetails>
      <ShippingPackage>PackageThickEnvelope</ShippingPackage>
      <WeightMajor unit="lbs">0</WeightMajor>
      <WeightMinor unit="oz">6</WeightMinor>
    </ShippingPackageDetails>
    <ReturnPolicy><ReturnsAcceptedOption>ReturnsNotAccepted</ReturnsAcceptedOption></ReturnPolicy>
  </Item>`;

  const res = await callEbayTradingApi(env, callName, innerXml);
  const itemId = extractXmlTag(res.xml, "ItemID");
  return {
    dryRun,
    itemId,
    ebayUrl: itemId && itemId !== "0" ? `https://www.ebay.com/itm/${itemId}` : null,
    title,
    standardPrice: prices.standardPrice,
    premiumPrice: prices.premiumPrice,
    stdQty,
    prmQty,
    warnings: res.warnings,
  };
}

export async function syncCardStudioToGoogleSheets(webhookUrl, payload) {
  if (!webhookUrl) return { skipped: true };
  const resp = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "sync_card_studio",
      timestamp: new Date().toISOString(),
      designs: payload.designs || [],
      runs: payload.runs || [],
      queue: payload.queue || [],
    }),
  });
  return { ok: resp.ok, status: resp.status };
}
