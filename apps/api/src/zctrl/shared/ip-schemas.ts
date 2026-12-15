import { isValidIpv4Cidr } from '@repo/utils';
import { z } from 'zod';

/** Zod schema for an IPv4 CIDR string (host/mask). */
export const cidrSchema = z.string().refine(isValidIpv4Cidr, 'must be IPv4 CIDR, e.g. "10.0.1.0/24"');
