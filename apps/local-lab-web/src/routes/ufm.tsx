import { createFileRoute } from '@tanstack/react-router';

import { UfmPage } from '@/features/ufm/ufm-page';

export const Route = createFileRoute('/ufm')({ component: UfmPage });
