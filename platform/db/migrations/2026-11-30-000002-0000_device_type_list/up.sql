-- Device type is a fixed list with Other (ADR-0040). Zigbee2MQTT words such
-- as Router, EndDevice and unknown become other. No CHECK constraint: Core
-- reads any value it doesn't recognise as other.
UPDATE devices
SET device_type = CASE
    WHEN lower(device_type) IN (
        'light', 'switch', 'strip', 'lock', 'cover', 'fan',
        'climate', 'contact', 'occupancy', 'sensor'
    ) THEN lower(device_type)
    ELSE 'other'
END
WHERE device_type NOT IN (
    'light', 'switch', 'strip', 'lock', 'cover', 'fan',
    'climate', 'contact', 'occupancy', 'sensor', 'other'
);

UPDATE device_tombstones
SET device_type = CASE
    WHEN lower(device_type) IN (
        'light', 'switch', 'strip', 'lock', 'cover', 'fan',
        'climate', 'contact', 'occupancy', 'sensor'
    ) THEN lower(device_type)
    ELSE 'other'
END
WHERE device_type NOT IN (
    'light', 'switch', 'strip', 'lock', 'cover', 'fan',
    'climate', 'contact', 'occupancy', 'sensor', 'other'
);
