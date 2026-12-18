import React, { useState } from 'react';
import { BACKEND_ORIGIN } from '../services/api';

// Larguras liberadas no vercel.json ("images.sizes"): outra largura é recusada
export const PHOTO_BIG = 1080; // foto da rifa
export const PHOTO_SMALL = 384; // logo e miniaturas

// Foto enviada pelo painel: a Vercel busca a original uma vez no servidor, reduz e
// entrega a cópia dela a todos os visitantes. A original não muda, e o servidor (que
// tem franquia de rede pequena) deixa de mandar a foto inteira para cada um.
const lightUrl = (url: string, width: number) => (
  import.meta.env.PROD && url.startsWith(`${BACKEND_ORIGIN}/uploads/`)
    ? `/_vercel/image?url=${encodeURIComponent(url)}&w=${width}&q=75`
    : url
);

type PhotoProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src' | 'width'> & {
  url: string;
  width: number;
  // Nem a reduzida nem a original abriram
  onFail?: () => void;
};

// Se a cópia reduzida falhar (limite da Vercel, site em outra hospedagem), abre a original
const Photo: React.FC<PhotoProps> = ({ url, width, onFail, alt = '', ...rest }) => {
  const [useOriginal, setUseOriginal] = useState<string | null>(null);
  const src = useOriginal === url ? url : lightUrl(url, width);
  return (
    <img
      {...rest}
      src={src}
      alt={alt}
      onError={() => { if (src !== url) setUseOriginal(url); else onFail?.(); }}
    />
  );
};

export default Photo;
