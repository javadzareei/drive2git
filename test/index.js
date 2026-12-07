// Entry point so `node --test test/` works on Node 22.12+ and Node 24+
// (unflagged `require(esm)`), where passing a directory path invokes the module loader.
"use strict";

require("./code.test.mjs");

require("./sync-resilience.test.mjs");
require("./discovery-and-visibility.test.mjs");
