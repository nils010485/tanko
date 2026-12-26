import { useId } from 'react';

const mask =
    'M50 24Q55 21 64 20L91 6Q94 4.5 94 8L89 49Q66 53 55 71H45Q34 53 11 49L6 8Q6 4.5 9 6L36 20Q45 21 50 24ZM15 17L18 36L29 25ZM85 17L82 36L71 25ZM23 38Q30 51 44 52Q40 43 23 38ZM77 38Q70 51 56 52Q60 43 77 38Z';
const book = 'M5 55Q26 57 47 78V94Q29 82 5 78ZM95 55Q74 57 53 78V94Q71 82 95 78Z';
const depths = Array.from({ length: 18 }, (_, i) => i - 8);

export function SetupKitsune() {
    const glaze = useId();
    return (
        <div className="setup-scene" aria-hidden="true">
            <div className="setup-fox">
                {depths.map(z => (
                    <svg key={z} aria-hidden="true" viewBox="0 0 100 100" style={{ transform: `translateZ(${z}px)` }}>
                        {z === 9 && (
                            <defs>
                                <linearGradient id={glaze} x2=".35" y2="1">
                                    <stop stopColor="#ffda92" />
                                    <stop offset=".35" stopColor="#ff8447" />
                                    <stop offset="1" stopColor="#fc4818" />
                                </linearGradient>
                            </defs>
                        )}
                        <path d={mask} fillRule="evenodd" fill={z === 9 ? `url(#${glaze})` : z === 8 ? '#ffbf83' : '#a63819'} />
                        <path d={book} fill={z === 9 ? '#fff5dc' : '#ae805e'} />
                    </svg>
                ))}
            </div>
        </div>
    );
}
