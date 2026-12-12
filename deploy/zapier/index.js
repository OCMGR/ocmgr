const { version: platformVersion } = require('zapier-platform-core');
const { version } = require('./package.json');
const { authentication, creates, searches, triggers } = require('./operations');
module.exports = {
  version,
  platformVersion,
  authentication,
  creates,
  searches,
  triggers,
  flags: { cleanInputData: false },
};
