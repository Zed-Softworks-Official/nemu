-- Device type is a fixed list with Other (ADR-0040). Zigbee2MQTT words such
-- as Router, EndDevice and unknown become other. No CHECK constraint: Core
-- reads any value it doesn't recognise as other.
CREATE OR REPLACE FUNCTION pg_temp.listed_device_type(stored text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN lower(stored) IN (
            'light', 'switch', 'strip', 'lock', 'cover', 'fan',
            'climate', 'contact', 'occupancy', 'sensor'
        ) THEN lower(stored)
        ELSE 'other'
    END
$$;

UPDATE devices
SET device_type = pg_temp.listed_device_type(device_type)
WHERE device_type <> pg_temp.listed_device_type(device_type);

UPDATE device_tombstones
SET device_type = pg_temp.listed_device_type(device_type)
WHERE device_type <> pg_temp.listed_device_type(device_type);
