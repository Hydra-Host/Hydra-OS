// A contact row has exactly one parent, so an organization contact is copied onto a new zone row.

export type NewZoneContactInput = {
  name: string;
  title: string;
  email: string;
  phone: string;
  contactType: string;
  isShippingContact: boolean;
};

export type ExistingZoneContactInput = {
  existingContactId: string;
  contactType: string;
  isShippingContact: boolean;
  title?: string;
  phone?: string;
};

export type ZoneContactAssignmentInput = NewZoneContactInput | ExistingZoneContactInput;

export type OrganizationContactSource = {
  id: string;
  name: string;
  title: string | null;
  email: string;
  phone: string | null;
};

export type ResolvedZoneContact<T extends ZoneContactAssignmentInput = ZoneContactAssignmentInput> = {
  name: string;
  title: string;
  email: string;
  phone: string;
  contactType: T['contactType'];
  isShippingContact: boolean;
};

export class ZoneContactAssignmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZoneContactAssignmentError';
  }
}

function isExistingContact(contact: ZoneContactAssignmentInput): contact is ExistingZoneContactInput {
  return 'existingContactId' in contact;
}

function filled(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function existingContactIds(contacts: readonly ZoneContactAssignmentInput[]): string[] {
  return contacts.flatMap((contact) => (isExistingContact(contact) ? [contact.existingContactId] : []));
}

export function resolveZoneContactAssignments<T extends ZoneContactAssignmentInput>(
  contacts: readonly T[],
  sources: readonly OrganizationContactSource[],
): ResolvedZoneContact<T>[] {
  const ids = existingContactIds(contacts);
  if (new Set(ids).size !== ids.length) {
    throw new ZoneContactAssignmentError('Each organization contact can only be assigned once');
  }

  const byId = new Map(sources.map((source) => [source.id, source]));
  const resolved: ResolvedZoneContact<T>[] = [];

  for (const contact of contacts) {
    if (!isExistingContact(contact)) {
      resolved.push({
        name: contact.name,
        title: contact.title,
        email: contact.email,
        phone: contact.phone,
        contactType: contact.contactType,
        isShippingContact: contact.isShippingContact,
      });
      continue;
    }

    const source = byId.get(contact.existingContactId);
    if (!source) {
      throw new ZoneContactAssignmentError('One or more contacts do not belong to this organization');
    }

    const title = filled(contact.title) ?? filled(source.title);
    const phone = filled(contact.phone) ?? filled(source.phone);
    if (!title || !phone) {
      let missing = 'a phone';
      if (!title && !phone) missing = 'a title and phone';
      else if (!title) missing = 'a title';
      throw new ZoneContactAssignmentError(
        `Contact "${source.name}" needs ${missing} before it can be assigned to a zone`,
      );
    }

    resolved.push({
      name: source.name,
      title,
      email: source.email,
      phone,
      contactType: contact.contactType,
      isShippingContact: contact.isShippingContact,
    });
  }

  return resolved;
}

/** Fields of a directory contact that an assignment copies onto a zone (Prisma `select`). */
export const zoneContactSourceSelect = {
  id: true,
  name: true,
  title: true,
  email: true,
  phone: true,
} as const satisfies Record<keyof OrganizationContactSource, true>;

/** Matches the live directory contacts of one organization among the referenced ids (Prisma `where`). */
export function zoneContactSourceWhere(ids: readonly string[], organizationId: string) {
  return { id: { in: [...ids] }, organizationId, deletedAt: null };
}

/** The slice of a Prisma client (or transaction) that loads directory contacts. */
export type OrganizationContactSourceReader = {
  contact: {
    findMany(args: {
      where: ReturnType<typeof zoneContactSourceWhere>;
      select: typeof zoneContactSourceSelect;
    }): Promise<OrganizationContactSource[]>;
  };
};

/** Loads the organization directory contacts referenced by `contacts`; skips the query when none are. */
export async function loadOrganizationContactSources(
  db: OrganizationContactSourceReader,
  organizationId: string,
  contacts: readonly ZoneContactAssignmentInput[],
): Promise<OrganizationContactSource[]> {
  const ids = [...new Set(existingContactIds(contacts))];
  if (ids.length === 0) return [];
  return db.contact.findMany({
    where: zoneContactSourceWhere(ids, organizationId),
    select: zoneContactSourceSelect,
  });
}

/** Resolves zone-create contacts; `onAssignmentError` maps a {@link ZoneContactAssignmentError} to the caller's error. */
export function zoneContactsForCreate<T extends ZoneContactAssignmentInput>(
  contacts: readonly T[],
  sources: readonly OrganizationContactSource[],
  onAssignmentError: (message: string) => Error,
): ResolvedZoneContact<T>[] {
  try {
    return resolveZoneContactAssignments(contacts, sources);
  } catch (error) {
    if (error instanceof ZoneContactAssignmentError) {
      throw onAssignmentError(error.message);
    }
    throw error;
  }
}
