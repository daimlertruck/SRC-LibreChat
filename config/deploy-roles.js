require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const path = require('path');
const mongoose = require('mongoose');
const { runRoleDeploy } = require('@librechat/api');
const { createModels } = require('@librechat/data-schemas');
createModels(mongoose);
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { roleDeps, configDeps } = require('~/server/services/Admin');
const { silentExit } = require('./helpers');
const connect = require('./connect');

(async () => {
  let code = 1;
  try {
    await connect();
    code = await runRoleDeploy(process.argv.slice(2), {
      roleDeps,
      configDeps,
      print: (line) => console.log(line),
    });
  } catch (error) {
    console.error('Role deploy failed:', error);
  } finally {
    await mongoose.disconnect();
  }
  silentExit(code);
})();
