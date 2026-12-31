import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { env, getOAuthCallbackUrl } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../db/prisma.js';
import { AppError, conflict, unauthorized } from '../../utils/errors.js';
import { decryptSecret, encryptSecret } from '../../utils/crypto.js';
import { JwtUserPayload } from './auth.types.js';
import { linkUserToInstallation } from './access.js';
import { GitHubService } from '../github/github.service.js';

const JWT_ALGORITHM = 'HS256';
const JWT_ISSUER = 'pr-reviewer';
const JWT_AUDIENCE = 'pr-reviewer-dashboard';
const TOKEN_SCOPES = 'read:user user:email repo';

interface GitHubInstallationSummary {
  id: number;
  account?: {
    login?: string;
    type?: string;
  };
}

export class AuthService {
  /** Cryptographically random OAuth `state` value (CSRF protection). */
  public static createOAuthState(): string {
    return crypto.randomBytes(32).toString('base64url');
  }

  /**
   * Build the GitHub OAuth authorize URL. `redirect_uri` must exactly match the
   * callback configured on the GitHub App, otherwise GitHub refuses the flow.
   */
  public static generateGithubAuthUrl(state: string): string {
    const params = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      redirect_uri: getOAuthCallbackUrl(),
      scope: TOKEN_SCOPES,
      state,
      allow_signup: 'false',
    });

    return `https://github.com/login/oauth/authorize?${params.toString()}`;
  }

  /**
   * Exchange a GitHub OAuth code for an access token, upsert the user and
   * provision their tenant access.
   */
  public static async handleGithubOAuthCallback(code: string) {
    try {
      const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: getOAuthCallbackUrl(),
        }),
        signal: AbortSignal.timeout(env.GITHUB_API_TIMEOUT_MS),
      });

      const tokenData = (await tokenResponse.json()) as {
        access_token?: string;
        error?: string;
        error_description?: string;
      };

      if (!tokenData.access_token) {
        throw unauthorized(
          tokenData.error_description || tokenData.error || 'Failed to exchange GitHub OAuth code'
        );
      }

      const accessToken = tokenData.access_token;

      const userResponse = await fetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'AI-PR-Reviewer',
          Accept: 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(env.GITHUB_API_TIMEOUT_MS),
      });

      if (!userResponse.ok) {
        throw unauthorized('Failed to fetch GitHub user profile');
      }

      const githubProfile = (await userResponse.json()) as {
        id: number;
        login: string;
        name?: string;
        email?: string;
        avatar_url?: string;
      };

      let userEmail = githubProfile.email;
      if (!userEmail) {
        try {
          const emailResponse = await fetch('https://api.github.com/user/emails', {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'User-Agent': 'AI-PR-Reviewer',
              Accept: 'application/vnd.github+json',
            },
            signal: AbortSignal.timeout(env.GITHUB_API_TIMEOUT_MS),
          });
          const emails = (await emailResponse.json()) as Array<{
            email: string;
            primary: boolean;
            verified: boolean;
          }>;
          const primaryEmail = Array.isArray(emails)
            ? emails.find((entry) => entry.primary && entry.verified)
            : undefined;
          if (primaryEmail) {
            userEmail = primaryEmail.email;
          }
        } catch (error) {
          logger.warn({ error }, 'Could not fetch secondary GitHub emails');
        }
      }

      const encryptedToken = encryptSecret(accessToken);

      const user = await prisma.user.upsert({
        where: { githubId: String(githubProfile.id) },
        update: {
          username: githubProfile.login,
          name: githubProfile.name || githubProfile.login,
          email: userEmail,
          avatarUrl: githubProfile.avatar_url,
          accessToken: encryptedToken,
        },
        create: {
          githubId: String(githubProfile.id),
          username: githubProfile.login,
          name: githubProfile.name || githubProfile.login,
          email: userEmail,
          avatarUrl: githubProfile.avatar_url,
          accessToken: encryptedToken,
        },
      });

      const provisioning = await this.provisionUserAccess(user.id, githubProfile.login, accessToken);

      const token = this.signToken({
        userId: user.id,
        githubId: user.githubId,
        username: user.username,
      });

      logger.info(
        { userId: user.id, username: user.username, ...provisioning },
        'GitHub OAuth login completed'
      );

      return { user, token };
    } catch (error) {
      logger.error({ error }, 'GitHub OAuth callback exchange failed');
      throw error;
    }
  }

  /**
   * Determines which installations and repositories the user can access, from
   * GitHub's own answer for that user. Runs at login and on demand.
   *
   * Failures never block login; `authorized: false` means GitHub rejected the
   * stored token and the user has to connect again.
   */
  public static async provisionUserAccess(
    userId: string,
    username: string,
    accessToken: string
  ): Promise<{ authorized: boolean; linkedInstallations: number; claimedRepositories: number }> {
    let authorized = true;
    let linkedInstallations = 0;
    let claimedRepositories = 0;

    try {
      const response = await this.githubGet('/user/installations?per_page=100', accessToken);

      if (response.ok) {
        const data = (await response.json()) as { installations?: GitHubInstallationSummary[] };
        const installations = data.installations ?? [];
        const linkedIds: string[] = [];

        for (const installation of installations) {
          const installationRow = await prisma.installation.upsert({
            where: { installationId: BigInt(installation.id) },
            update: {
              ...(installation.account?.login ? { accountName: installation.account.login } : {}),
            },
            create: {
              installationId: BigInt(installation.id),
              accountName: installation.account?.login ?? 'Unknown',
              accountType: installation.account?.type === 'Organization' ? 'ORGANIZATION' : 'USER',
            },
          });
          linkedIds.push(installationRow.id);

          // Makes repositories appear even if their webhook was never received.
          if (GitHubService.isConfigured() && !installationRow.isSuspended) {
            await GitHubService.syncInstallationRepositories(installation.id).catch((error) => {
              logger.warn({ error, installationId: installation.id }, 'Repository sync failed');
            });
          }

          const repoIds = await this.listUserRepositoryIds(installation.id, accessToken);
          if (repoIds) {
            await linkUserToInstallation(userId, installationRow.id, repoIds);
            linkedInstallations += 1;
          }
        }

        // Access that GitHub no longer reports is withdrawn here too.
        if (installations.length < 100) {
          await prisma.userInstallation.deleteMany({
            where: { userId, installationId: { notIn: linkedIds } },
          });
        }
      } else {
        authorized = response.status !== 401;
        logger.warn({ status: response.status }, 'Could not list user installations');
      }
    } catch (error) {
      logger.warn({ error }, 'Failed to provision installations for user');
    }

    try {
      const claim = await prisma.repository.updateMany({
        where: { owner: username, ownerUserId: null },
        data: { ownerUserId: userId },
      });
      claimedRepositories = claim.count;
    } catch (error) {
      logger.warn({ error }, 'Failed to claim repositories for user');
    }

    return { authorized, linkedInstallations, claimedRepositories };
  }

  /** Re-reads access from GitHub with the stored token (e.g. after installing the app). */
  public static async refreshUserAccess(userId: string): Promise<void> {
    const reconnect = 'Your GitHub connection has expired. Sign out, then connect GitHub again.';
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { username: true, accessToken: true },
    });

    let token: string;
    try {
      if (!user?.accessToken) throw new Error('No stored token');
      token = decryptSecret(user.accessToken);
    } catch {
      throw conflict(reconnect);
    }

    const { authorized } = await this.provisionUserAccess(userId, user.username, token);
    if (!authorized) throw conflict(reconnect);
  }

  private static githubGet(path: string, accessToken: string): Promise<globalThis.Response> {
    return fetch(`https://api.github.com${path}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'AI-PR-Reviewer',
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(env.GITHUB_API_TIMEOUT_MS),
    });
  }

  /** Repository ids this user can open in an installation; null if GitHub fails. */
  private static async listUserRepositoryIds(
    installationId: number,
    accessToken: string
  ): Promise<bigint[] | null> {
    const ids: bigint[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const response = await this.githubGet(
        `/user/installations/${installationId}/repositories?per_page=100&page=${page}`,
        accessToken
      );
      if (!response.ok) {
        logger.warn({ status: response.status, installationId }, 'Could not list user repositories');
        return null;
      }
      const { repositories = [] } = (await response.json()) as { repositories?: Array<{ id: number }> };
      ids.push(...repositories.map((repo) => BigInt(repo.id)));
      if (repositories.length < 100) break;
    }
    return ids;
  }

  public static signToken(payload: JwtUserPayload): string {
    return jwt.sign(payload, env.JWT_SECRET, {
      algorithm: JWT_ALGORITHM,
      expiresIn: '7d',
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
  }

  /**
   * Verifies signature *and* pins the algorithm/issuer/audience, blocking
   * `alg: none` and algorithm-confusion attacks.
   */
  public static verifyToken(token: string): JwtUserPayload {
    try {
      const decoded = jwt.verify(token, env.JWT_SECRET, {
        algorithms: [JWT_ALGORITHM],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });

      if (typeof decoded === 'string' || !decoded || typeof decoded.userId !== 'string') {
        throw unauthorized('Malformed authentication token');
      }

      return {
        userId: decoded.userId,
        githubId: String(decoded.githubId ?? ''),
        username: String(decoded.username ?? ''),
      };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw unauthorized('Invalid or expired authentication token');
    }
  }

  /** Returns the user's stored (encrypted) GitHub token, decrypted. */
  public static async getUserAccessToken(userId: string): Promise<string | null> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { accessToken: true },
    });

    if (!user?.accessToken) return null;
    return decryptSecret(user.accessToken);
  }

  public static async getUserById(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        githubId: true,
        username: true,
        name: true,
        email: true,
        avatarUrl: true,
        createdAt: true,
        repositories: {
          select: {
            id: true,
            name: true,
            fullName: true,
            autoReviewEnabled: true,
          },
        },
      },
    });
  }
}
