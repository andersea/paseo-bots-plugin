// Static requires keep the complete SDK and its protocol validators in the
// prepared bundle. esbuild initializes each group only on the first call.
let daemon, mail, mcp;
exports.daemonSdk = () => daemon ??= require("./daemon-sdk.ts");
exports.mailSdk = () => mail ??= require("./mail-sdk.ts");
exports.mcpSdk = () => mcp ??= require("./mcp-sdk.ts");
exports.convert = (...args) => require("html-to-text").convert(...args);
