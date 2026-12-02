import { config } from "../config/index.js";

let activeTabs = 0;
const tabQueue = [];

export const getTabPoolStatus = () => ({
  activeTabs,
  maxConcurrentTabs: config.maxConcurrentTabs,
  queuedTabs: tabQueue.length,
});

export const acquireTabSlot = (signal) => {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (activeTabs < config.maxConcurrentTabs) {
    activeTabs++;
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const grant = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      tabQueue.splice(tabQueue.indexOf(grant), 1);
      reject(signal.reason);
    };
    tabQueue.push(grant);
    signal?.addEventListener("abort", cancel, { once: true });
  });
};

export const releaseTabSlot = () => {
  if (tabQueue.length > 0) {
    const nextResolve = tabQueue.shift();
    nextResolve();
  } else {
    activeTabs = Math.max(0, activeTabs - 1);
  }
};
