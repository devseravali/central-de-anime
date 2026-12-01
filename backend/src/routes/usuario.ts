import { Router, Request, Response } from 'express';

import { prisma } from '../config/prisma';
import { authMiddleware } from '../middlewares/authMiddleware';
import { adminMiddleware } from '../middlewares/adminMiddleware';
import { usuarioController } from '../controllers/usuarioController';
import { usuarioService } from '../services/usuarioService';
import { newPasswordSchema } from '../schemas/common/password.schema';

const UsuarioRouter = Router();

function parseId(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;

  const n = Number.parseInt(value, 10);

  return Number.isNaN(n) ? undefined : n;
}

function hasOnlyAllowedFields(
  payload: Record<string, unknown>,
  allowedFields: string[]
): boolean {
  const payloadKeys = Object.keys(payload);

  return payloadKeys.every((key) => allowedFields.includes(key));
}

async function handleUpdateProfile(
  req: Request,
  res: Response,
  usuarioId: number
): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const allowedFields = ['nome', 'email', 'senha', 'avatar'];

  if (!hasOnlyAllowedFields(body, allowedFields)) {
    res.status(400).json({ message: 'Dados de entrada inválidos' });
    return;
  }

  if (body.senha !== undefined && !newPasswordSchema.safeParse(body.senha).success) {
    res.status(400).json({ message: 'Dados de entrada inválidos' });
    return;
  }

  const usuario = await usuarioService.updateProfile(usuarioId, {
    nome: body.nome as string | undefined,
    email: body.email as string | undefined,
    senha: body.senha as string | undefined,
    avatar: (body.avatar as string | null | undefined),
  });

  res.status(200).json({ message: 'OK', usuario });
}

/**
 * @swagger
 * /auth/sessions:
 *   get:
 *     summary: Lista as sessões de um usuário
 *     description: >
 *       Retorna as sessões autenticadas de um usuário.
 *       O próprio usuário pode consultar suas sessões e administradores
 *       podem consultar as sessões de qualquer usuário.
 *     tags:
 *       - Sessões
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: usuarioId
 *         required: true
 *         description: ID do usuário cujas sessões serão consultadas
 *         schema:
 *           type: integer
 *           example: 1
 *     responses:
 *       200:
 *         description: Sessões listadas com sucesso
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: OK
 *                 sessions:
 *                   type: array
 *                   items:
 *                     type: object
 *                     description: Dados da sessão
 *       400:
 *         description: usuarioId não informado ou inválido
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: usuarioId é obrigatório como query param
 *       401:
 *         description: Token de autenticação ausente ou inválido
 *       403:
 *         description: Acesso negado
 *       500:
 *         description: Erro interno do servidor
 */

// Protected routes for profile and updates
/**
 * @swagger
 * /usuario/me:
 *   get:
 *     summary: Obtém perfil do usuário autenticado
 *     tags:
 *       - Usuário
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Perfil retornado com sucesso
 *       401:
 *         description: Usuário não autenticado
 */
UsuarioRouter.get('/me', authMiddleware, usuarioController.getProfile);

/**
 * @swagger
 * /usuario/me:
 *   put:
 *     summary: Atualiza perfil do usuário autenticado
 *     tags:
 *       - Usuário
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *     responses:
 *       200:
 *         description: Perfil atualizado com sucesso
 *       400:
 *         description: Dados de entrada inválidos
 *       401:
 *         description: Usuário não autenticado
 *       404:
 *         description: Usuário não encontrado
 *       409:
 *         description: Email já em uso
 */
UsuarioRouter.put('/me', authMiddleware, async (req: Request, res: Response) => {
  try {
    const anyReq = req as any;
    const usuarioId = anyReq.user?.id;

    if (typeof usuarioId !== 'number') {
      res.status(401).json({ message: 'Usuário não autenticado' });
      return;
    }

    await handleUpdateProfile(req, res, usuarioId);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Erro ao atualizar perfil';

    if (message === 'Usuário não encontrado') {
      res.status(404).json({ message });
      return;
    }

    if (message === 'Email já em uso') {
      res.status(409).json({ message });
      return;
    }

    res.status(400).json({ message });
  }
});

/**
 * @swagger
 * /usuario:
 *   get:
 *     summary: Lista usuários
 *     description: Requer autenticação e privilégios de administrador.
 *     tags:
 *       - Usuário
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Usuários listados com sucesso
 *       401:
 *         description: Usuário não autenticado
 *       403:
 *         description: Acesso negado
 *       500:
 *         description: Erro ao listar usuários
 */
UsuarioRouter.get('/', authMiddleware, adminMiddleware, async (_req: Request, res: Response) => {
  try {
    const users = await prisma.usuario.findMany({
      select: {
        id: true,
        nome: true,
        email: true,
        avatar: true,
        status: true,
        criadoEm: true,
        atualizadoEm: true,
      },
      take: 200,
    });

    res.status(200).json({
      users: users.map((user) => ({
        id: user.id,
        nome: user.nome,
        email: user.email,
        avatar: user.avatar,
        status: user.status,
        criadoEm: user.criadoEm,
        atualizadoEm: user.atualizadoEm,
      })),
    });
  } catch (error) {
    console.error('Erro ao listar usuários', error);
    res.status(500).json({ message: 'Erro ao listar usuários' });
  }
});

// Promote to admin (route may be used by admin flows)
/**
 * @swagger
 * /usuario/promote:
 *   post:
 *     summary: Promove usuário para administrador
 *     tags:
 *       - Usuário
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Usuário promovido com sucesso
 *       401:
 *         description: Usuário não autenticado
 *       403:
 *         description: Acesso negado
 */
UsuarioRouter.post('/promote', authMiddleware, adminMiddleware, usuarioController.promoteToAdmin);

/**
 * @swagger
 * /usuario/{id}:
 *   put:
 *     summary: Atualiza usuário por ID
 *     tags:
 *       - Usuário
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *           example: 1
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *     responses:
 *       200:
 *         description: Usuário atualizado com sucesso
 *       400:
 *         description: Dados de entrada inválidos
 *       403:
 *         description: Acesso negado
 *       404:
 *         description: Usuário não encontrado
 *       409:
 *         description: Email já em uso
 */
UsuarioRouter.put('/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = parseId(req.params.id);

    if (id === undefined) {
      res.status(400).json({ message: 'Dados de entrada inválidos' });
      return;
    }

    const anyReq = req as any;

    if (anyReq.user?.id !== id && anyReq.user?.role !== 'ADMIN') {
      res.status(403).json({ message: 'Acesso negado' });
      return;
    }

    if (
      Object.prototype.hasOwnProperty.call(req.body ?? {}, 'status') &&
      anyReq.user?.role !== 'ADMIN'
    ) {
      res.status(403).json({ message: 'Alteração de status não permitida neste endpoint' });
      return;
    }

    await handleUpdateProfile(req, res, id);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Erro ao atualizar perfil';

    if (message === 'Usuário não encontrado') {
      res.status(404).json({ message });
      return;
    }

    if (message === 'Email já em uso') {
      res.status(409).json({ message });
      return;
    }

    res.status(400).json({ message });
  }
});

// Get user by id
/**
 * @swagger
 * /usuario/{id}:
 *   get:
 *     summary: Busca usuário por ID
 *     description: Requer autenticação; somente o próprio usuário ou um administrador pode consultar.
 *     tags:
 *       - Usuário
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *           example: 1
 *     responses:
 *       200:
 *         description: Usuário retornado com sucesso
 *       400:
 *         description: ID inválido
 *       401:
 *         description: Usuário não autenticado
 *       403:
 *         description: Acesso negado
 *       404:
 *         description: Usuário não encontrado
 */
UsuarioRouter.get('/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = parseId(req.params.id);

    if (id === undefined) {
      res.status(400).json({ message: 'Dados de entrada inválidos' });
      return;
    }

    if (req.user?.id !== id && req.user?.role !== 'ADMIN') {
      res.status(403).json({ message: 'Acesso negado' });
      return;
    }

    const user = await prisma.usuario.findUnique({
      where: { id },
      select: {
        id: true,
        nome: true,
        email: true,
        avatar: true,
        status: true,
        criadoEm: true,
        atualizadoEm: true,
      },
    });

    if (!user) {
      res.status(404).json({ message: 'Usuário não encontrado' });
      return;
    }

    res.status(200).json({
      message: 'OK',
      user: {
        id: user.id,
        nome: user.nome,
        email: user.email,
        avatar: user.avatar,
        status: user.status,
        criadoEm: user.criadoEm,
        atualizadoEm: user.atualizadoEm,
      },
    });
  } catch (error) {
    console.error('Erro ao buscar usuário', error);
    res.status(500).json({ message: 'Erro ao buscar usuário' });
  }
});

// Delete user
/**
 * @swagger
 * /usuario/{id}:
 *   delete:
 *     summary: Exclui usuário por ID
 *     tags:
 *       - Usuário
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *           example: 1
 *     responses:
 *       204:
 *         description: Usuário excluído com sucesso
 *       400:
 *         description: ID inválido
 *       403:
 *         description: Acesso negado
 *       404:
 *         description: Usuário não encontrado
 *       409:
 *         description: Usuário possui dependências externas
 */
UsuarioRouter.delete('/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    const id = parseId(req.params.id);

    if (id === undefined) {
      res.status(400).json({ message: 'Dados de entrada inválidos' });
      return;
    }

    const anyReq = req as any;

    if (anyReq.user?.id !== id && anyReq.user?.role !== 'ADMIN') {
      res.status(403).json({ message: 'Acesso negado' });
      return;
    }

    try {
      await prisma.usuario.delete({ where: { id } });
      res.status(204).send();
    } catch (err: any) {
      if (err && err.code === 'P2025') {
        res.status(404).json({ message: 'Usuário não encontrado' });
        return;
      }

      if (err && err.code === 'P2003') {
        res.status(409).json({ message: 'Não é possível deletar usuário devido a dependências externas' });
        return;
      }

      console.error('Erro ao deletar usuário', err);
      res.status(500).json({ message: 'Erro ao deletar usuário' });
    }
  } catch (error) {
    console.error('Erro na rota de excluir usuário', error);
    res.status(500).json({ message: 'Erro ao deletar usuário' });
  }
});

export default UsuarioRouter;