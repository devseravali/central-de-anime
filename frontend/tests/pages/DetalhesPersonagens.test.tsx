// @vitest-environment jsdom

import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import placeholder from '../../src/assets/placeholder.jpg';
import { usePersonagemDetailsData } from '../../src/hooks/UsePersonagemDetailsData/usePersonagemDetailsData';
import { DetalhesPersonagens } from '../../src/pages/DetalhesPersonagens/DetalhesPersonagens';
import { renderApp } from '../fixtures/renderApp';

vi.mock('../../src/hooks/UsePersonagemDetailsData/usePersonagemDetailsData', () => ({
  usePersonagemDetailsData: vi.fn(),
}));

afterEach(cleanup);

it('usa imagem de fallback para personagem sem foto e para falha de carregamento', () => {
  vi.mocked(usePersonagemDetailsData).mockReturnValue({
    personagem: { id: 1, nome: 'Akira', imagem: 'https://cdn.example.test/ausente.jpg' },
    related: [{ id: 2, nome: 'Yumi', imagem: null }],
    loading: false,
    error: null,
    isFavorite: false,
    favoriteLoading: false,
    favoriteError: null,
    handleToggleFavorite: vi.fn(async () => {}),
  });

  renderApp(<DetalhesPersonagens />, {
    initialEntry: '/personagens/1',
    path: '/personagens/:id',
  });

  expect(screen.getByRole('img', { name: 'Imagem de Yumi' }).getAttribute('src'))
    .toBe(placeholder);
  const image = screen.getByRole('img', { name: 'Imagem de Akira' });
  fireEvent.error(image);
  expect(image.getAttribute('src')).toBe(placeholder);
});
