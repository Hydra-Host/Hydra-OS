import { Card, CardContent } from '@repo/ui/components/card';

export function EntityNotFoundCard({ entity, id }: { entity: string; id: string }) {
  return (
    <Card>
      <CardContent className="py-8 text-center">
        <p className="text-muted-foreground">
          The {entity} with ID {id} could not be found.
        </p>
      </CardContent>
    </Card>
  );
}
