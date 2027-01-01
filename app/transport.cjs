"use strict";
const https = require("node:https");
const tls = require("node:tls");

// Honor the host's HTTPS proxy and certificate store, including managed
// networks. Keep the normal hostname and certificate checks on every request.
let certificates;
function publicAgent() {
  if (!certificates) {
    certificates=[...new Set([...tls.getCACertificates("default"),...tls.getCACertificates("system")])];
  }
  return new https.Agent({keepAlive:false,proxyEnv:process.env,ca:certificates,rejectUnauthorized:true});
}
module.exports={publicAgent};
