package vn.viread.android;

import android.content.Context;
import android.util.AttributeSet;
import android.widget.LinearLayout;

/** Keep messages and actions within easy reach on tablets, including after rotation. */
public final class ReadingPanel extends LinearLayout {
    public ReadingPanel(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    @Override
    protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
        int maxWidth = Math.round(480 * getResources().getDisplayMetrics().density);
        int width = Math.min(MeasureSpec.getSize(widthMeasureSpec), maxWidth);
        super.onMeasure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), heightMeasureSpec);
    }
}
