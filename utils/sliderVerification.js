const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const publicPageUrl = (url) => {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
};

export class VerificationRequiredError extends Error {
  constructor(attempts = 0, reason = "rejected") {
    super(attempts
      ? `速卖通滑块验证未通过（已自动尝试 ${attempts} 次），验证页已保留；完成验证后重试。`
      : "速卖通安全验证尚未通过，当前验证组件无法自动拖动；验证页已保留，完成验证后重试。");
    this.code = "CAPTCHA_REQUIRED";
    this.attempts = attempts;
    this.reason = reason;
    this.preservePage = true;
  }
}

const loginRequired = () => Object.assign(
  new Error("速卖通页面已跳转登录，页面已保留；请在采集器 Chrome 窗口登录后重试。"),
  { code: "LOGIN_REQUIRED", preservePage: true },
);

/** Read visible widgets in every frame, including cross-origin challenge frames. */
export const inspectVerification = async (page) => {
  const states = [];
  let incomplete = false;
  for (const frame of page.frames()) {
    try {
      if (frame !== page.mainFrame()) {
        const owner = await frame.frameElement();
        try {
          if (!owner || !await owner.evaluate((element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) continue;
        } finally {
          await owner?.dispose();
        }
      }
      const state = await frame.evaluate(() => {
        const visible = (element) => element && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
          element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
        const firstVisible = (selector) => [...document.querySelectorAll(selector)].find(visible);
        const legacy = firstVisible(".nc_scale");
        const modern = firstVisible("#aliyunCaptcha-sliding-slider");
        const legacyDone = legacy && (legacy.querySelector(".btn_ok, .nc-success") ||
          /验证成功|verification (?:passed|successful)/i.test(legacy.innerText));
        // A product's image carousel or a hidden login widget is not a CAPTCHA.
        const challengeUrl = location.hostname === "sec.aliexpress.com" ||
          /\/(?:punish|_____tmd_____|captcha)(?:[/.]|$)/i.test(location.pathname);
        const challengeTitle = /captcha verification|security (?:check|verification)|人机验证|安全验证/i.test(document.title);
        const modernRoot = firstVisible("#aliyunCaptcha-sliding-wrapper, #aliyunCaptcha-window-popup") || modern?.parentElement;
        const modernText = modernRoot?.innerText || "";
        const modernDone = /验证成功|verification (?:passed|successful)/i.test(modernText);
        // Puzzle and image-restoration sliders must not be dragged blindly to the end.
        const modernSlideToEnd = /(?:拖动|滑动).*(?:最右|右侧|右边)|drag.*(?:right|end)/i.test(modernText);
        const legacyHandle = legacy && firstVisible('.nc_scale [id$="_n1z"], .nc_scale .btn_slide');
        return {
          required: Boolean((legacy && !legacyDone) || (modernRoot && !modernDone) || challengeUrl || challengeTitle),
          family: legacyHandle && !legacyDone ? "legacy" : modern && modernSlideToEnd ? "modern" : null,
          login: /^(?:login|passport)\.aliexpress\.com$/i.test(location.hostname),
        };
      });
      states.push({ ...state, frame });
    } catch {
      // Navigation can replace a frame between enumeration and evaluation.
      // A still-present unreadable frame may contain the challenge, so it is not a pass.
      if (page.frames().includes(frame)) incomplete = true;
    }
  }
  return {
    observed: !incomplete && states.some((state) => state.frame === page.mainFrame()),
    required: states.some((state) => state.required),
    login: states.some((state) => state.login && state.frame === page.mainFrame()),
    slider: states.find((state) => state.family) || null,
    frames: states,
  };
};

/** Use real element geometry; Puppeteer boundingBox coordinates include iframe offsets. */
export const dragVisibleSlider = async (page, slider, { durationMs = 900 } = {}) => {
  const selector = slider.family === "legacy"
    ? '.nc_scale [id$="_n1z"], .nc_scale .btn_slide'
    : "#aliyunCaptcha-sliding-slider";
  const handles = await slider.frame.$$(selector);
  try {
    for (const handle of handles) {
      if (!await handle.evaluate((element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) continue;
      await handle.scrollIntoView();
      const trackHandle = await handle.evaluateHandle((element, family) => {
        if (family === "legacy") return element.closest(".nc_scale");
        // Modern markup varies; only accept a horizontal ancestor around this known handle.
        const box = element.getBoundingClientRect();
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          const rect = parent.getBoundingClientRect();
          if (rect.width > box.width * 2 && rect.height >= box.height && rect.height < box.height * 2) return parent;
        }
        return null;
      }, slider.family);
      try {
        const track = trackHandle.asElement();
        const [handleBox, trackBox] = await Promise.all([handle.boundingBox(), track?.boundingBox()]);
        if (!handleBox || !trackBox) continue;
        const startX = handleBox.x + handleBox.width / 2;
        // Cross the endpoint slightly so widgets that require the full travel distance fire.
        const endX = trackBox.x + trackBox.width - handleBox.width / 2 + 2;
        const y = handleBox.y + handleBox.height / 2;
        if (endX - startX < 20 || handleBox.x < trackBox.x - 2 ||
            y < trackBox.y || y > trackBox.y + trackBox.height) continue;
        await page.mouse.move(startX, y);
        await page.mouse.down();
        try {
          const steps = 30;
          for (let step = 1; step <= steps; step++) {
            const progress = step / steps;
            const distance = progress * progress * (3 - 2 * progress);
            await page.mouse.move(startX + (endX - startX) * distance, y);
            if (durationMs) await pause(durationMs / steps);
          }
        } finally {
          await page.mouse.up();
        }
        return true;
      } finally {
        await trackHandle.dispose();
      }
    }
    return false;
  } finally {
    await Promise.all(handles.map((handle) => handle.dispose()));
  }
};

const refreshRejectedSlider = async (state) => {
  for (const { frame } of state.frames) {
    const links = await frame.$$(".nc-container .errloading a, .nc-container .nc-refresh, #aliyunCaptcha-sliding-refresh");
    try {
      for (const link of links) {
        if (await link.evaluate((element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) {
          await link.click();
          return;
        }
      }
    } finally {
      await Promise.all(links.map((link) => link.dispose()));
    }
  }
};

/** At most two gestures per challenge. Widget disappearance is not business success. */
export const resolveSliderVerification = async (page, {
  maxAttempts = 2,
  renderTimeoutMs = 2500,
  attemptTimeoutMs = 7000,
  pollMs = 250,
  durationMs = 900,
  onAttempt = () => {},
  inspect = inspectVerification,
  drag = dragVisibleSlider,
  refresh = refreshRejectedSlider,
} = {}) => {
  let state = await inspect(page);
  let attempts = 0;
  const renderDeadline = Date.now() + renderTimeoutMs;
  while (state.required && !state.slider && Date.now() < renderDeadline) {
    await pause(pollMs);
    state = await inspect(page);
  }
  while (state.required && state.slider && attempts < maxAttempts) {
    attempts++;
    onAttempt(attempts);
    let dragged = false;
    try {
      dragged = await drag(page, state.slider, { durationMs });
    } catch {
      // A challenge can navigate while the pointer is down. Inspect the result below.
    }
    const deadline = Date.now() + attemptTimeoutMs;
    do {
      await pause(pollMs);
      state = await inspect(page);
      if (state.observed !== false && !state.required) return { attempts };
    } while (Date.now() < deadline);
    if (!dragged) break;
    if (attempts < maxAttempts) {
      await refresh(state).catch(() => {});
      await pause(pollMs);
      state = await inspect(page);
    }
  }
  if (state.required || state.observed === false) throw new VerificationRequiredError(attempts, state.slider ? "rejected" : "unsupported");
  return { attempts };
};

/** Give data loading its own budget after verification, and never accept a CAPTCHA as data. */
export const waitForVerifiedData = async (page, readData, {
  timeoutMs = 15000,
  pollMs = 500,
  verificationOptions = {},
  inspect = inspectVerification,
  resolve = resolveSliderVerification,
} = {}) => {
  let deadline = Date.now() + timeoutMs;
  let verification = null;
  do {
    const state = await inspect(page);
    if (state.observed === false) {
      await pause(pollMs);
      continue;
    }
    if (state.required) {
      if (verification) throw new VerificationRequiredError(verification.attempts, "returned");
      const started = Date.now();
      verification = await resolve(page, verificationOptions);
      deadline += Date.now() - started;
      continue;
    }
    if (state.login) throw loginRequired();
    const data = await readData();
    if (data !== null && data !== undefined) return data;
    await pause(pollMs);
  } while (Date.now() < deadline);
  return null;
};

/** Retain only blocked work pages; repeated controller retries do not restart the gestures. */
export class VerificationPages {
  constructor(inspect = inspectVerification) {
    this.entries = new Map();
    this.inspect = inspect;
  }

  async acquire(browser, kind) {
    let reusable = null;
    for (const [page, entry] of this.entries) {
      if (page.isClosed()) { this.entries.delete(page); continue; }
      if (entry.kind !== kind || !entry.error) continue;
      const state = await this.inspect(page);
      if (state.observed === false) throw entry.error;
      if (state.required) throw entry.error.code === "CAPTCHA_REQUIRED" ? entry.error : new VerificationRequiredError();
      if (state.login) throw loginRequired();
      reusable ||= page;
    }
    const page = reusable || await browser.newPage();
    this.entries.set(page, { kind, error: null });
    return page;
  }

  async release(page, error) {
    if (error?.preservePage && !page.isClosed()) {
      this.entries.get(page).error = error;
    } else {
      this.entries.delete(page);
      if (!page.isClosed()) await page.close();
    }
  }

  pages(kind) {
    return [...this.entries].filter(([page, entry]) => entry.kind === kind && !page.isClosed()).map(([page]) => page);
  }
}
