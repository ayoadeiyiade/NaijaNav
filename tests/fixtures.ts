// A trimmed OSRM response shaped like the real API: depart, a left turn, a roundabout, arrive.
export const OSRM_OK = {
  code: 'Ok',
  routes: [
    {
      distance: 3200,
      duration: 480,
      legs: [
        {
          steps: [
            { distance: 900, duration: 120, name: 'Ikorodu Road', maneuver: { type: 'depart', modifier: 'straight', location: [3.3685, 6.523] }, geometry: { coordinates: [[3.3685, 6.523], [3.3686, 6.5231], [3.37, 6.53], [3.371, 6.5305]] } },
            { distance: 1500, duration: 240, name: 'Mobolaji Bank Anthony Way', maneuver: { type: 'turn', modifier: 'left', location: [3.371, 6.5305] }, geometry: { coordinates: [[3.371, 6.5305], [3.38, 6.54], [3.39, 6.55]] } },
            { distance: 800, duration: 120, name: '', maneuver: { type: 'roundabout', modifier: 'right', exit: 2, location: [3.39, 6.55] }, geometry: { coordinates: [[3.39, 6.55], [3.395, 6.553]] } },
            { distance: 0, duration: 0, name: 'Allen Avenue', maneuver: { type: 'arrive', modifier: 'right', location: [3.395, 6.553] }, geometry: { coordinates: [[3.395, 6.553], [3.395, 6.553]] } },
          ],
        },
      ],
    },
  ],
};

export const PHOTON_OK = {
  features: [
    { geometry: { coordinates: [3.3521, 6.6018] }, properties: { name: 'Ikeja City Mall', street: 'Obafemi Awolowo Way', district: 'Alausa', city: 'Ikeja', state: 'Lagos', countrycode: 'NG', osm_type: 'W', osm_id: 111 } },
    { geometry: { coordinates: [-0.1, 51.5] }, properties: { name: 'Ikeja Road London', countrycode: 'GB', osm_type: 'N', osm_id: 2 } },
    { geometry: { coordinates: [3.3521, 6.6018] }, properties: { name: 'Ikeja City Mall', countrycode: 'NG', osm_type: 'W', osm_id: 111, state: 'Lagos' } },
  ],
};

export const NOMINATIM_OK = [
  { lat: '6.4281', lon: '3.4219', display_name: 'Victoria Island, Eti-Osa, Lagos, 106104, Nigeria', name: 'Victoria Island', osm_type: 'relation', osm_id: 9 },
  { lat: '51.5', lon: '-0.1', display_name: 'Victoria, London, UK', name: 'Victoria', osm_type: 'node', osm_id: 8 },
];
