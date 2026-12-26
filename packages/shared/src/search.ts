export function normalizeTitle(title: string): string {
    return title
        .normalize('NFKC')
        .toLowerCase()
        .normalize('NFD')
        .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
        .normalize('NFC')
        .replace(/[^\p{L}\p{M}\p{N}+]+/gu, ' ')
        .trim();
}

export function titleScorer(query: string) {
    const phrase = normalizeTitle(query);
    const terms = phrase.split(' ');
    const last = terms[terms.length - 1];
    const partial = last.length >= 2 && !/\p{N}$/u.test(last);
    const continuous = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(phrase);
    return (title: string): number => {
        if (!phrase || title === phrase) return 6;
        if (title.startsWith(`${phrase} `) || (continuous && title.startsWith(phrase))) return 5;
        if (` ${title} `.includes(` ${phrase} `) || (continuous && title.includes(phrase))) return 4;
        const words = title.split(' ');
        let matched = 0;
        for (const term of terms) {
            if (words.includes(term)) matched++;
        }
        if (matched === terms.length) return 3;
        if (partial && title.startsWith(phrase)) return 2;
        return matched / terms.length;
    };
}
