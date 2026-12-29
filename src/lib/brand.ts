import desktop from "../../src-tauri/tauri.conf.json";

// The display name is independent of the executable, storage and credential identifiers.
export const APP_NAME = desktop.productName;
export const APP_ICON = "/lasx.svg";
export const UPSTREAM_NAME = "NexQ";
export const MAINTAINER = "RedRatInHat";
export const MANUAL_UPDATES = desktop.plugins.updater.endpoints.length === 0;
