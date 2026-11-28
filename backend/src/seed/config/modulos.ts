import { main as Status } from '../auxiliares/Status';
import { main as Generos } from '../auxiliares/Generos';
import { main as Estudios } from '../auxiliares/Estudios';
import { main as Plataformas } from '../auxiliares/Plataformas';
import { main as Tags } from '../auxiliares/Tags';
import { main as Franquias } from '../auxiliares/Franquias';
import { main as Capas } from '../auxiliares/Capas';
import { main as Estacoes } from '../auxiliares/Estacoes';
import { main as Animes } from '../entidades/Animes';
import { main as Personagens } from '../entidades/Personagens';
import { main as Episodios } from '../entidades/Episodios';
import { main as AnimeGenero } from '../relacionamentos/AnimeGenero';
import { main as AnimePersonagem } from '../relacionamentos/AnimePersonagem';
import { main as AnimePlataforma } from '../relacionamentos/AnimePlataforma';
import { main as AnimeTag } from '../relacionamentos/AnimeTag';
import { main as AnimeStatus } from '../atualizacoes/AnimeStatus';

export const modules = [
  Status, Generos, Estudios, Plataformas, Tags, Franquias, Capas, Estacoes,
  Animes, Personagens, Episodios,
  AnimeGenero, AnimePersonagem, AnimePlataforma, AnimeTag,
  AnimeStatus,
];

// Mapa nominal usado apenas pelos runners administrativos de producao, que
// executam um seed por vez na ordem de dependencia aprovada em PRODUCTION_SEEDS.
export const namedModules = {
  status: Status, generos: Generos, estudios: Estudios, plataformas: Plataformas, tags: Tags,
  franquias: Franquias, capas: Capas, estacoes: Estacoes, animes: Animes, personagens: Personagens,
  episodios: Episodios, 'anime-genero': AnimeGenero, 'anime-personagem': AnimePersonagem,
  'anime-plataforma': AnimePlataforma, 'anime-tag': AnimeTag,
} as const;
