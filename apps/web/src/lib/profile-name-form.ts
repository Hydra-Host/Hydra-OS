import { isUnchangedPlainText, personNameInputSchema, type UpdateUserRequest } from '@repo/api-client';
import { z } from 'zod';

export interface ProfileNames {
  firstName: string;
  lastName: string;
}

// `columns` holds the raw name columns, the same baseline that changedProfileFields compares against.
export const buildProfileFormSchema = (columns: ProfileNames) =>
  z.object({
    firstName: personNameInputSchema('First name', columns.firstName),
    lastName: personNameInputSchema('Last name', columns.lastName),
  });

// A name left as stored is not resent (`isUnchangedPlainText` is a trimmed comparison only, no plain-text rule).
// `columns` holds the raw name columns: a field whose column is empty is always sent, so the column is filled.
export const changedProfileFields = (data: ProfileNames, columns: ProfileNames): UpdateUserRequest => ({
  ...(isUnchangedPlainText(columns.firstName)(data.firstName) ? {} : { firstName: data.firstName }),
  ...(isUnchangedPlainText(columns.lastName)(data.lastName) ? {} : { lastName: data.lastName }),
});
