// Calls the library of conformance/clib/shapes.synd as docs/clib.md shows it for Unity and Godot: test/clib.test.ts
// builds and starts it.
using System;
using System.Runtime.InteropServices;
using System.Text;

[StructLayout(LayoutKind.Sequential)]
struct Point
{
    public double x, y;
}

static class Shapes
{
    const string Library = "shapes";

    [DllImport(Library)]
    public static extern long add(long a, long b);

    [DllImport(Library)]
    [return: MarshalAs(UnmanagedType.I1)]
    public static extern bool flip([MarshalAs(UnmanagedType.I1)] bool yes);

    [DllImport(Library)]
    public static extern Point move_by(Point p, double dx, double dy);

    [DllImport(Library)]
    public static extern double total(double[] items, UIntPtr count);

    [DllImport(Library)]
    static extern IntPtr hello(byte[] name, UIntPtr nameLength, out UIntPtr length);

    [DllImport(Library)]
    static extern IntPtr squares(long count, out UIntPtr length);

    [DllImport(Library)]
    [return: MarshalAs(UnmanagedType.I1)]
    static extern bool parse(byte[] text, UIntPtr textLength, out long result);

    [DllImport(Library)]
    static extern void shapes_free(IntPtr block);

    [DllImport(Library)]
    static extern IntPtr shapes_last_error();

    public static string Hello(string name)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(name);
        UIntPtr length;
        return TakeText(hello(bytes, (UIntPtr)bytes.Length, out length), length);
    }

    public static int[] Squares(long count)
    {
        UIntPtr length;
        IntPtr block = squares(count, out length);
        int[] items = new int[(int)length];
        Marshal.Copy(block, items, 0, items.Length);
        shapes_free(block);
        return items;
    }

    public static long Parse(string text)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(text);
        long result;
        if (!parse(bytes, (UIntPtr)bytes.Length, out result)) throw new InvalidOperationException(LastError());
        return result;
    }

    // Copies the text and gives its memory back.
    static string TakeText(IntPtr block, UIntPtr length)
    {
        byte[] bytes = new byte[(int)length];
        Marshal.Copy(block, bytes, 0, bytes.Length);
        shapes_free(block);
        return Encoding.UTF8.GetString(bytes);
    }

    // This one belongs to the library: it is not given back.
    static string LastError()
    {
        IntPtr text = shapes_last_error();
        int length = 0;
        while (Marshal.ReadByte(text, length) != 0) length++;
        byte[] bytes = new byte[length];
        Marshal.Copy(text, bytes, 0, length);
        return Encoding.UTF8.GetString(bytes);
    }
}

static class Program
{
    static int Main()
    {
        if (Shapes.add(2, 3) != 5 || Shapes.flip(true) || !Shapes.flip(false)) return 1;
        Point p = Shapes.move_by(new Point { x = 1, y = 2 }, 10, 20);
        if (p.x != 11 || p.y != 22) return 2;
        if (Shapes.total(new double[] { 1, 2.5 }, (UIntPtr)2) != 3.5) return 3;
        if (Shapes.Hello("Zoë") != "Hello, Zoë!" || Shapes.Hello("") != "Hello, !") return 4;
        if (string.Join(" ", Shapes.Squares(4)) != "1 4 9 16" || Shapes.Squares(0).Length != 0) return 5;
        if (Shapes.Parse("42") != 42) return 6;
        try
        {
            Shapes.Parse("x");
            return 7;
        }
        catch (InvalidOperationException wrong)
        {
            if (wrong.Message.Length == 0) return 8;
            Console.WriteLine("from C#: " + wrong.Message);
        }
        return 0;
    }
}
