const families = [["gemini", "Gemini"], ["3p", "Claude / GPT"]];
const periods = [["5h", 300], ["weekly", 10080]];

// Only the official CLI knows which models share a bucket. Never infer a reset.
module.exports = function groups(data) {
    const buckets = new Map();
    for (const group of data?.groups || []) {
        for (const bucket of group.buckets || []) buckets.set(bucket.id, bucket);
    }
    return families.map(([id, name]) => ({
        id, name,
        windows: periods.map(([window, minutes]) => {
            const bucket = buckets.get(id + "-" + window);
            const fraction = bucket?.remaining_fraction;
            const reset = bucket?.reset_time ? Date.parse(bucket.reset_time) : null;
            const valid = Number.isFinite(fraction) && fraction >= 0 && fraction <= 1;
            return { minutes, left: valid ? fraction * 100 : null,
                reset: Number.isFinite(reset) ? reset : null };
        }),
    }));
};