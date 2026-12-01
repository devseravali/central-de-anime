import React from "react";
import { Link } from 'react-router-dom';
import type { PersonagemHookData } from "../../../types/Personagem";
import placeholder from '../../../assets/placeholder.jpg';
import { applyImageFallback } from '../../../utils/imageFallback';
import { resolveApiMediaUrl } from '../../../utils/mediaUrl';
import { PersonagemCardContainer, PersonagemImage, FigurePersonagem, PersonagemCaption, PersonagemName, PersonagemRole } from "./PersonagemCardStyle";
    
type PersonagemCardProps = {
  nome: string;
  imagem?: string;
  className?: string;
  id?: string | number;
  personagem?: PersonagemHookData;
  onClick?: () => void;
  urlBase?: string;
};

export const PersonagemCard: React.FC<PersonagemCardProps> = ({
  nome,
  imagem,
  className,
  id,
  personagem,
  onClick,
  urlBase,
}) => {
  const backendOrigin = React.useMemo(() => {
    if (!urlBase) return undefined;
    try {
      return new URL(urlBase).origin;
    } catch {
      return undefined;
    }
  }, [urlBase]);

  const normalizeImageSrc = (value?: string | null) => {
    const image = value?.trim();
    return image ? resolveApiMediaUrl(image, backendOrigin) : null;
  };

  const dataNome = personagem?.nome ? String(personagem.nome) : null;
  const dataImagem = personagem?.imagem ? String(personagem.imagem) : null;
  const personagemRole =
    typeof personagem?.role === 'string'
      ? personagem.role
      : typeof personagem?.papel === 'string'
        ? personagem.papel
        : null;

  const displayNome = dataNome ?? nome;
  const displayImagem =
    normalizeImageSrc(dataImagem) ??
    normalizeImageSrc(imagem) ??
    placeholder;

  const content = (
    <>
      <FigurePersonagem>
        <PersonagemImage
          src={displayImagem}
          alt={`Imagem de ${displayNome}`}
          onError={(event) => applyImageFallback(event.currentTarget, placeholder)}
        />

        <PersonagemCaption>
          <PersonagemName>{displayNome}</PersonagemName>
          {personagemRole && (
            <PersonagemRole onClick={onClick}>{personagemRole}</PersonagemRole>
          )}
        </PersonagemCaption>
      </FigurePersonagem>
    </>
  );

  return (
    <PersonagemCardContainer className={className}>
      {id !== undefined && id !== null ? (
        <Link
          to={`/personagens/${id}`}
          aria-label={`Ver detalhes de ${displayNome}`}
          onClick={() => {
            if (typeof onClick === 'function') onClick();
          }}
          style={{ display: 'block' }}
        >
          {content}
        </Link>
      ) : (
        <PersonagemRole
          onClick={() => {
            if (typeof onClick === 'function') onClick();
          }}
          role={onClick ? 'button' : undefined}
          tabIndex={onClick ? 0 : undefined}
          onKeyDown={(e) => {
            if (!onClick) return;
            if (e.key === 'Enter' || e.key === ' ') onClick();
          }}
        >
          {content}
        </PersonagemRole>
      )}
    </PersonagemCardContainer>
  );
};