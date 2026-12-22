import { envDefault, secretSetting } from '@hydrahost/plugin-sdk';
import { z } from 'zod';

export const RadarGeocodingConfigSchema = z
  .object({
    secretKey: secretSetting(z.string())
      .min(1)
      .default(envDefault('RADAR_SECRET_KEY'))
      .describe('Radar server-side secret API key (prj_live_sk_… / prj_test_sk_…).'),
    apiUrl: z
      .string()
      .url()
      .default(envDefault('RADAR_API_URL', 'https://api.radar.io'))
      .describe('Radar API base URL.'),
  })
  .describe('radar-geocoding plugin settings.');

export type RadarGeocodingConfig = z.infer<typeof RadarGeocodingConfigSchema>;

export const AddressSuggestionSchema = z
  .object({
    formattedAddress: z.string().describe('Full single-line address from Radar.'),
    addressLineOne: z.string().describe('Street line (Radar addressLabel, falling back to formattedAddress).'),
    city: z.string().describe('City or locality (may be empty).'),
    stateOrProvince: z.string().describe('State / province code or name (may be empty).'),
    postalCode: z.string().describe('Postal / ZIP code (may be empty).'),
    country: z.string().describe('Country display name (may be empty).'),
    countryCode: z.string().describe('ISO 3166-1 alpha-2 country code (may be empty).'),
    latitude: z.number().describe('Latitude of the match.'),
    longitude: z.number().describe('Longitude of the match.'),
  })
  .describe('A normalized address suggestion that maps onto the zone address form fields.');

export type AddressSuggestion = z.infer<typeof AddressSuggestionSchema>;
