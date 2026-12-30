import { TAGGABLE_PERMISSIONS, type ObjectTag, type TagObjectTypeValue } from '@repo/api-client';
import { tagOptionLabel } from '@repo/domain-ui/components/table-tag-filter';
import { Skeleton } from '@repo/ui/components/skeleton';
import { StagedTagList } from '@repo/ui/components/staged-tag-list';
import { TagChip } from '@repo/ui/components/tag-chip';
import { unwrapErrorMessage } from '@repo/utils';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { usePermissions } from '~/hooks/use-permissions';
import { tsr } from '~/lib/api';

const labelled = (tags: ObjectTag[]) => tags.map((tag) => ({ ...tag, name: tagOptionLabel(tag) }));

interface TagsEditorProps {
  objectType: TagObjectTypeValue;
  objectId: string;
  /** Called after a successful save; the owner refetches reads that nest `tags`. */
  onSaved?: () => void;
}

/** Staged tag editor for detail headers; read-only chips without the kind's update permission. Mount with `key={objectId}`. */
export function TagsEditor({ objectType, objectId, onSaved }: TagsEditorProps) {
  const queryClient = useQueryClient();
  const { can, isLoading: isPermissionPending } = usePermissions();
  const { resource, action } = TAGGABLE_PERMISSIONS[objectType];
  const queryKey = ['tag-objects', objectType, objectId];
  const { data, isPending } = tsr.getObjectTags.useQuery({ queryKey, queryData: { params: { objectType, objectId } } });
  // Silent: ts-rest resolves declared 4xx statuses (including 409) instead of throwing,
  // so handleSave checks result.status before updating cache or toasting.
  const save = tsr.replaceObjectTags.useMutation({ meta: { silent: true } });

  const handleSave = async (tagIds: string[]) => {
    let result;
    try {
      result = await save.mutateAsync({ params: { objectType, objectId }, body: { tagIds } });
    } catch (error) {
      toast.error(unwrapErrorMessage(error, 'Failed to save tags'));
      throw error;
    }
    if (result.status !== 200) {
      const message = unwrapErrorMessage(result, 'Failed to save tags');
      toast.error(message);
      throw new Error(message);
    }
    queryClient.setQueryData(queryKey, result);
    void queryClient.invalidateQueries({ queryKey: ['tags'] });
    toast.success('Tags saved');
    onSaved?.();
  };

  if (isPending || isPermissionPending) return <Skeleton className="h-6 w-44" />;
  if (data?.status !== 200) return <p className="text-destructive text-xs">Failed to load tags</p>;

  if (!can(resource, action)) {
    return (
      <div className="flex flex-wrap items-center gap-1">
        {labelled(data.body.assigned).map((tag) => (
          <TagChip key={tag.id} to="/tags/$tagId" params={{ tagId: tag.id }} name={tag.name} color={tag.color} />
        ))}
      </div>
    );
  }

  return (
    <StagedTagList
      assigned={labelled(data.body.assigned)}
      available={labelled(data.body.available)}
      onSave={handleSave}
    />
  );
}
