'use strict';
/** What the settings say about receipts. Mirrors src/modules/payments/fiscal.service.ts. */
const LIVE = { 'fiscal.mode': /^webkassa$/i };
const REQUIRED = ['login', 'password', 'cashboxUniqueNumber', 'apiKey'];
const WHERE = 'На сайте: «Настройки», раздел «Чеки и налоги»';

/** With no address the server talks to Webkassa's test system. */
const isTestHost = (url) => !url || /\/\/dev/i.test(url);

/** Restaurants whose receipts go to Webkassa, with what is wrong there. */
async function liveRestaurants(db) {
  const found = await db.collection('restaurants').find(LIVE).toArray();
  return found.map(({ _id, name, fiscal }) => ({
    _id,
    name,
    incomplete: REQUIRED.some((key) => !fiscal[key]),
    test: isTestHost(fiscal.apiUrl),
  }));
}

/** Receipts of every kind that Webkassa has not confirmed yet. */
async function unsentReceipts(db, restaurants) {
  const mine = { restaurantId: { $in: restaurants.map((r) => r._id) } };
  const count = async (status) => {
    const filter = { ...mine, fiscalStatus: status };
    const counts = await Promise.all([
      ...['payments', 'refunds', 'cash_operations'].map((name) =>
        db.collection(name).countDocuments(filter),
      ),
      db.collection('shifts').countDocuments({ ...filter, status: 'CLOSED' }),
    ]);
    return counts.reduce((sum, n) => sum + n, 0);
  };
  return { waiting: await count('PENDING'), refused: await count('ERROR') };
}

module.exports = { LIVE, WHERE, liveRestaurants, unsentReceipts };
