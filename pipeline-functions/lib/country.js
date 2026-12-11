'use strict';
/** The country of an IP address, from a database that ships with the function (public domain), so no address is sent anywhere. */
const fs = require('fs');
const path = require('path');

let reader = null;

function countryOf(ip) {
  try {
    if (!reader) {
      const { Reader } = require('mmdb-lib');
      const dir = path.dirname(require.resolve('@ip-location-db/geo-whois-asn-country-mmdb/package.json'));
      reader = new Reader(fs.readFileSync(path.join(dir, 'geo-whois-asn-country.mmdb')));
    }
    return (reader.get(String(ip)) || {}).country_code || '';
  } catch (e) {
    return '';
  }
}

module.exports = { countryOf };
