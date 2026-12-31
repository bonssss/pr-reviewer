import { Router } from 'express';
import { RepositoryController } from './repository.controller.js';
import {
  authenticateToken,
  requireInstallationAccess,
  requireRepositoryAccess,
} from '../auth/auth.middleware.js';
import { refreshRateLimiter, requireTrustedMutation } from '../../config/rate-limit.js';
import { asyncHandler } from '../../utils/errors.js';

export const repositoryRouter = Router();

// Every repository endpoint is tenant scoped: no session, no data.
repositoryRouter.use(requireTrustedMutation);
repositoryRouter.use(authenticateToken);

repositoryRouter.get(
  '/install-url',
  asyncHandler(async (req, res) => RepositoryController.getInstallUrl(req, res))
);

repositoryRouter.get(
  '/names',
  asyncHandler(async (req, res) => RepositoryController.getNames(req, res))
);

repositoryRouter.post(
  '/refresh',
  refreshRateLimiter,
  asyncHandler(async (req, res) => RepositoryController.refreshAccess(req, res))
);

repositoryRouter.get(
  '/',
  asyncHandler(async (req, res) => RepositoryController.getRepositories(req, res))
);

repositoryRouter.post(
  '/sync/:installationId',
  requireInstallationAccess,
  asyncHandler(async (req, res) => RepositoryController.syncRepositories(req, res))
);

repositoryRouter.get(
  '/:id',
  requireRepositoryAccess,
  asyncHandler(async (req, res) => RepositoryController.getRepository(req, res))
);

repositoryRouter.patch(
  '/:id',
  requireRepositoryAccess,
  asyncHandler(async (req, res) => RepositoryController.updateRepository(req, res))
);
