'use strict';
/**
 * Vercel serverless entry point for the SIROMS API.
 *
 * Vercel runs every file in the top-level /api folder as a serverless function,
 * and vercel.json rewrites every /api/* request here. This file adds nothing to
 * the application itself: it reuses backend/src/app.js (the same Express app
 * that `npm start` runs through backend/src/server.js) and only does what a
 * serverless function needs:
 *   - check the configuration and connect to MongoDB Atlas once per cold start,
 *     then reuse that connection for later requests to the same instance;
 *   - create the Express app after the connection exists (the session store
 *     uses the open Mongoose client);
 *   - export a (req, res) handler, which is what the Vercel Node.js runtime calls.
 *
 * Local development does not use this file: run `npm start` in backend/.
 */
const { assertConfig } = require('../backend/src/config/env');
require('../backend/src/models');                      // register every model once
const { connectDB } = require('../backend/src/config/db');
const { createApp } = require('../backend/src/app');

let appPromise = null;

function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      assertConfig();
      await connectDB();
      return createApp();
    })().catch(err => {
      appPromise = null;                               // let the next request retry
      throw err;
    });
  }
  return appPromise;
}

module.exports = async function handler(req, res) {
  let app;
  try {
    app = await getApp();
  } catch (err) {
    // Never log the connection string: it contains credentials.
    const detail = err.code === 'CONFIG' ? err.message : String(err.message || err).replace(/mongodb(\+srv)?:\/\/[^\s]+/g, 'mongodb://<redacted>');
    console.error('[SIROMS] API failed to start:', detail);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify({
      ok: false,
      error: {
        code: 'SERVER_START_FAILED',
        message: 'The SIROMS server could not start. Check the Vercel environment variables and the MongoDB Atlas network access list.'
      }
    }));
    return;
  }
  return app(req, res);
};
