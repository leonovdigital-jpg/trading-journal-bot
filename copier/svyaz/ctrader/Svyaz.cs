using System;
using System.Diagnostics;
using System.Globalization;
using cAlgo.API;

namespace cAlgo.Robots
{
    // Link test between cTrader and the Mac window. NO TRADING: there are no order calls here.
    [Robot(AccessRights = AccessRights.None)]
    public class Svyaz : Robot
    {
        [Parameter("Window address", DefaultValue = "http://127.0.0.1:47615")]
        public string Url { get; set; }

        private string _ack = "";
        private string _rtt = "";

        protected override void OnStart()
        {
            Timer.Start(1);
        }

        protected override void OnTimer()
        {
            string note;
            try
            {
                var c = CultureInfo.InvariantCulture;
                var query = "/ping?term=cTrader&account=" + Account.Number.ToString(c)
                    + "&symbol=" + Uri.EscapeDataString(SymbolName)
                    + "&bid=" + Symbol.Bid.ToString(c)
                    + "&ask=" + Symbol.Ask.ToString(c)
                    + "&margin=" + Account.FreeMargin.ToString("F2", c)
                    + "&ack=" + _ack + "&rtt=" + _rtt;
                var watch = Stopwatch.StartNew();
                var response = Http.Get(Url + query);
                if (response.IsSuccessful)
                {
                    _ack = response.Body;
                    _rtt = watch.Elapsed.TotalMilliseconds.ToString("F1", c);
                    note = "OK, " + _rtt + " ms";
                }
                else
                {
                    note = "NO, code " + response.StatusCode;
                }
            }
            catch (Exception e)
            {
                note = "NO, " + e.GetType().Name + ": " + e.Message;
            }
            Chart.DrawStaticText("svyaz", "Svyaz (link test, no trading)\nNetwork: " + note,
                VerticalAlignment.Bottom, HorizontalAlignment.Left, Color.DodgerBlue);
        }
    }
}
