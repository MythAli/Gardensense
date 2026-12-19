/* Finds the plant row for a zone id sent by the Pi (like "z1"), creating it if this is the first time
    that zone has been seen. Runs on the client of an open transaction. */

const getPlantId = async (client, zoneId) => {
  const found = await client.query("SELECT id FROM plants WHERE zone_id = $1;", [
    zoneId,
  ]);
  if (found.rows.length > 0) return found.rows[0].id;

  // First time seeing this zone: "z3" becomes "Zone 3"
  const zoneName = `Zone ${zoneId.replace(/^z/i, "")}`;
  const created = await client.query(
    `INSERT INTO plants (zone_id, zone_name) VALUES ($1, $2)
     ON CONFLICT (zone_id) DO UPDATE SET zone_id = EXCLUDED.zone_id
     RETURNING id;`,
    [zoneId, zoneName],
  );
  return created.rows[0].id;
};

module.exports = getPlantId;
